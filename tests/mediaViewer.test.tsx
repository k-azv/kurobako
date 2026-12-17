import { describe, expect, mock, spyOn, test } from "bun:test";
import { act, type ComponentProps } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createAppQueryClient, queryKeys } from "@/api/queries";
import { ConfigOverwriteDialog } from "@/components/shared/ConfigOverwriteDialog";
import type {
  VersionApplyError,
  ViewerVersionApplyFeedback,
} from "@/components/shared/workspaceContracts";
import type { VersionApplyOutcome } from "@/features/canvas/configOverwritePreview";
import * as mediaOrigin from "@/lib/mediaOrigin";
import { MediaViewer } from "@/features/media/MediaViewer";
import { MetadataPanel } from "@/features/media/mediaViewerMetadata";
import {
  Assets,
  Generation,
  type AssetMetadata,
  type ModelCapabilities,
  type NodeVersion,
} from "@/mygo";
import {
  cleanupDom,
  click,
  flushMicrotasks,
  pressKey,
  render,
  type RenderedView,
} from "./helpers/dom";
import { makeInputMode, makeMediaPreview, makeProvider, makeVersion } from "./helpers/factories";
import { installFakeClock } from "./helpers/fakeTimers";
import { useZhLocale } from "./helpers/zhLocale";

useZhLocale();

const preview = (name: string) =>
  makeMediaPreview({
    name,
    media_url: `/versions/${encodeURIComponent(name)}.png`,
    size_bytes: 12,
    width: 640,
    height: 360,
  });
const ver = (id: string, num: number, ok = true): NodeVersion =>
  makeVersion({
    id,
    version_number: num,
    created_at: num,
    media: ok ? preview(`版本 ${num}`) : undefined,
  });
const paramsJson =
  '{"duration":"5","aspect_ratio":"adaptive","prompt_optimizer":"true","custom_flag":"精确值"}';
const meta = (overrides: Partial<AssetMetadata> = {}): AssetMetadata => ({
  asset_id: "asset-1",
  project_id: "project",
  provider_id: "provider-1",
  model_id: "model-1",
  input_mode: "reference",
  prompt: [{ type: "text", text: "雨夜镜头" }],
  params_json: paramsJson,
  created_at: 0,
  inputs: [],
  ...overrides,
});
const opt = (value: string, label = value) => ({ value, label });
const param = (key: string, _label: string, kind: string, ...options: ReturnType<typeof opt>[]) => ({
  key,
  kind,
  options,
  default: options[0]?.value ?? "",
  advanced: false,
  dynamic_options: false,
});
const arOverride = { disabled: false, default: "adaptive", options: [opt("adaptive", "自适应")] };
const catalogModel = (): ModelCapabilities => ({
  id: "model-1",
  label: "海螺视频 2.3",
  provider_id: "provider-1",
  provider_name: "MiniMax 主账号",
  preset_id: "minimax",
  protocol: "",
  node_kind: "video",
  supports_cancel: true,
  modes: [
    makeInputMode({
      id: "reference",
      parameter_overrides: { aspect_ratio: arOverride },
    }),
  ],
  parameters: [
    param("duration", "时长", "select", opt("5"), opt("10")),
    param("aspect_ratio", "画面比例", "select", opt("16:9", "横屏"), opt("9:16", "竖屏")),
    param("prompt_optimizer", "提示词优化", "toggle", opt("true", "开启"), opt("false", "关闭")),
  ],
  constraints: [],
});
const appliedOk = async () => ({ status: "applied" as const, message: "" });
const switchFlow = {
  onRequestSwitchVersion: async () => ({ apply: null }),
  onPreviewVersionConfig: async () => ({
    basis: { revision: 0, wire_signature: "[]" },
    preview: null,
    versionNumber: 1,
  }),
  onRetryVersionConfig: appliedOk,
  onRetryVersionCanvasReload: appliedOk,
};
async function openViewer(
  val: Partial<ComponentProps<typeof MediaViewer>["value"]> = {},
  props: Partial<Omit<ComponentProps<typeof MediaViewer>, "value">> = {},
) {
  await cleanupDom();
  const base = {
    nodeID: "node",
    source: "project-asset" as const,
    assetID: "asset-v1",
    kind: "image" as const,
    media: preview("版本 1"),
    versionID: "v1",
    selectedVersionID: "v2",
    versions: [ver("v1", 1), ver("v2", 2)],
  };
  const view = await render(
    <MediaViewer
      value={{ ...base, ...val }}
      close={() => {}}
      exportMedia={() => {}}
      exportState={{ status: "idle" }}
      versionSwitchFlow={switchFlow}
      {...props}
    />,
  );
  await flushMicrotasks(2);
  return view;
}
const pressStage = async (view: RenderedView, key: string) => (
  await pressKey(view.byTestID("media-viewer-stage"), key),
  await flushMicrotasks()
);
const textOf = (view: RenderedView, id: string) => view.byTestID(id).textContent;
const has = (view: RenderedView, id: string, sub: string) =>
  expect(textOf(view, id)).toContain(sub);
const absent = (view: RenderedView, id: string) => expect(view.queryTestID(id)).toBeNull();
const isDisabled = (view: RenderedView, id: string) =>
  view.byTestID<HTMLButtonElement>(id).disabled;

describe("MediaViewer version preview, selection, export, and dismiss", () => {
  test("Escape closes metadata panel first and closes viewer on second press", async () => {
    const close = mock(() => {});
    const spy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(meta({ asset_id: "asset-v1" }));
    try {
      const view = await openViewer({ metadataOpen: true, versions: [ver("v1", 1)] }, { close });
      expect(view.queryTestID("viewer-metadata-panel")).not.toBeNull();
      await pressStage(view, "Escape");
      expect(view.queryTestID("viewer-metadata-panel")).toBeNull();
      expect(close).not.toHaveBeenCalled();
      await pressStage(view, "Escape");
      expect(close).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test("navigates available versions by keyboard and skips missing media", async () => {
    const view = await openViewer({
      selectedVersionID: "v4",
      versions: [ver("v1", 1), ver("v2", 2, false), ver("v4", 4)],
    });
    has(view, "viewer-version-status", "V1 / 共 2 版");
    expect(isDisabled(view, "viewer-version-previous")).toBe(true);
    expect(isDisabled(view, "viewer-version-next")).toBe(false);

    await pressStage(view, "ArrowRight");
    has(view, "viewer-version-status", "V4 / 共 2 版");
    has(view, "viewer-version-selected", "当前选用");
    absent(view, "viewer-use-version");
    expect(isDisabled(view, "viewer-version-next")).toBe(true);

    await pressStage(view, "ArrowLeft");
    has(view, "viewer-version-status", "V1 / 共 2 版");
  });

  test("keeps metadata open across version switches and scopes config apply to starting version", async () => {
    const spy = spyOn(Assets, "getAssetMetadata").mockImplementation(async (id) =>
      meta({ asset_id: id, model_id: id === "asset-v1" ? "模型一" : "模型二", params_json: "{}" }),
    );
    try {
      const mv = await openViewer({ metadataOpen: true });
      has(mv, "viewer-metadata-panel", "模型一");
      await pressStage(mv, "ArrowRight");
      await flushMicrotasks();
      has(mv, "viewer-metadata-panel", "模型二");
      expect(spy.mock.calls.map(([id]) => id)).toEqual(["asset-v1", "asset-v2"]);
    } finally {
      spy.mockRestore();
    }

    const apply = Promise.withResolvers<VersionApplyOutcome>();
    const requested: string[] = [];
    const onApply = async (id: string) => (requested.push(id), apply.promise);
    const av = await openViewer(
      { metadataOpen: true },
      { versionSwitchFlow: undefined, onApplyVersionConfig: onApply },
    );
    await click(av.byTestID("viewer-apply-config"));
    await pressStage(av, "ArrowRight");
    const disabledWhilePending = isDisabled(av, "viewer-apply-config");
    await click(av.byTestID("viewer-apply-config"));
    apply.resolve({ status: "applied", message: "已应用第一版配置" });
    await flushMicrotasks(2);
    expect(av.queryTestID("viewer-apply-feedback")?.textContent ?? "").toBe("");
    expect(disabledWhilePending).toBe(true);
    expect(requested).toEqual(["v1"]);
    expect(isDisabled(av, "viewer-apply-config")).toBe(false);
  });

  test("anchors version selection to footer, omits when locked, and leaves arrows to playback", async () => {
    const reqs: Array<{ versionID: string; applyConfig: boolean }> = [];
    const onSwitch = async (_id: string, target: NodeVersion, applyConfig: boolean) => (
      reqs.push({ versionID: target.id, applyConfig }),
      { apply: { status: "write-failed" as const, message: "配置写入失败" } }
    );
    const sv = await openViewer(
      {},
      { versionSwitchFlow: { ...switchFlow, onRequestSwitchVersion: onSwitch } },
    );
    await click(sv.byTestID("viewer-use-version"));
    await flushMicrotasks();
    has(sv, "version-switch-dialog", "切换至版本 V1");
    await click(sv.byTestID("version-switch-confirm"));
    await flushMicrotasks();
    expect(reqs).toEqual([{ versionID: "v1", applyConfig: false }]);
    has(sv, "version-switch-partial", "已选用 V1");
    has(sv, "viewer-version-selected", "当前选用");
    absent(sv, "viewer-use-version");

    const lv = await openViewer({ taskLocked: true });
    expect(lv.queryTestID("viewer-version-status")).not.toBeNull();
    absent(lv, "viewer-use-version");

    const vv = await openViewer({ kind: "video" });
    await pressKey(
      vv.byTestID("viewer-video-scrubber").querySelector('[role="slider"]')!,
      "ArrowRight",
    );
    await flushMicrotasks();
    has(vv, "viewer-version-status", "V1 / 共 2 版");
  });

  test("exports the currently shown version and disables export while choosing or writing", async () => {
    const exported: Array<{ assetID?: string; name: string }> = [];
    const onExport = (entry: { assetID?: string; media: { name: string } }) =>
      exported.push({ assetID: entry.assetID, name: entry.media.name });
    const active = await openViewer({}, { exportMedia: onExport });
    await pressStage(active, "ArrowRight");
    await click(active.byRole("button", "另存为"));
    expect(exported).toEqual([{ assetID: "asset-v2", name: "版本 2" }]);

    let busyExports = 0;
    const exportState = {
      status: "writing" as const,
      source: { kind: "asset" as const, id: "asset-v1" },
      fileName: "版本 1.png",
      path: "/tmp/版本 1.png",
    };
    const busy = await openViewer(
      { versions: undefined },
      { versionSwitchFlow: undefined, exportState, exportMedia: () => void (busyExports += 1) },
    );
    const btn = busy.byRole<HTMLButtonElement>("button", "另存为");
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("aria-busy")).toBe("true");
    await click(btn);
    expect(busyExports).toBe(0);
  });
});

describe("MetadataPanel catalog and raw JSON", () => {
  const provider = makeProvider({
    id: "provider-1",
    name: "MiniMax 主账号",
    preset_id: "minimax",
    site_id: "cn",
    effective_base_url: "https://api.minimaxi.com",
  });
  const basePanel = {
    previews: {},
    error: "",
    kind: "video" as const,
  };
  const renderPanel = async (overrides: Partial<AssetMetadata> = {}) => {
    await cleanupDom();
    const view = await render(<MetadataPanel metadata={meta(overrides)} {...basePanel} />);
    await flushMicrotasks(2);
    return view;
  };

  test("renders readable facts, merged parameters, copies raw JSON, and distinguishes degraded states", async () => {
    const providerSpy = spyOn(Generation, "getProvidersState").mockResolvedValue({ status: "ready", providers: [provider] });
    const modelSpy = spyOn(Generation, "listModels").mockResolvedValue([catalogModel()]);
    let copied = "";
    const clip = { writeText: async (text: string) => void (copied = text) };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clip });
    try {
      const view = await renderPanel();
      const facts = () =>
        document.querySelector('[data-testid="viewer-metadata-facts"]')?.textContent ?? "";
      for (const txt of ["MiniMax 主账号", "海螺视频 2.3", "参考生成"])
        expect(facts()).toContain(txt);
      expect(facts()).not.toContain("provider-1");
      expect(facts()).not.toContain("model-1");
      has(view, "viewer-parameter-duration", "5 秒");
      has(view, "viewer-parameter-aspect_ratio", "自适应");
      has(view, "viewer-parameter-prompt_optimizer", "开启");
      has(view, "viewer-parameter-custom_flag", "精确值");
      expect(view.byTestID("viewer-raw-info")).toHaveProperty("open", false);

      const goodJson =
        '{ "duration" : "5", "custom_flag" : "精确值", "nested" : {"enabled":true} }';
      for (const [rawJson, malformed] of [
        [goodJson, false],
        ['{"duration":"5","broken":', true],
      ] as const) {
        const panel = await renderPanel({ params_json: rawJson });
        if (malformed) {
          const errEl = panel.byTestID("viewer-params-error");
          expect(errEl.textContent).toContain("参数 JSON");
          expect(errEl.parentElement!.textContent).not.toContain(rawJson);
        }
        const raw = panel.byTestID("viewer-raw-info");
        expect(raw).toHaveProperty("open", false);
        await click(raw.querySelector("summary")!);
        expect(raw).toHaveProperty("open", true);
        if (malformed) expect(raw.querySelector("pre")!.textContent).toBe(rawJson);
        await click(panel.byTestID("viewer-copy-raw-json"));
        await flushMicrotasks();
        expect(copied).toBe(rawJson);
        if (!malformed) has(panel, "viewer-copy-raw-json", "已复制");
      }

      modelSpy.mockResolvedValue([]);
      const states: Array<[string, () => Promise<{ status: "ready"; providers: (typeof provider)[] }>]> = [
        ["已删除供应商", async () => ({ status: "ready" as const, providers: [] })],
        ["模型已下架", async () => ({ status: "ready" as const, providers: [provider] })],
        ["目录查询失败", async () => Promise.reject(new Error("catalog unavailable"))],
      ];
      for (const [label, fn] of states) {
        providerSpy.mockImplementation(fn);
        const degraded = await renderPanel();
        expect(facts()).toContain(label);
        has(degraded, "viewer-metadata-degradation", label);
      }

      // 双目录已有缓存时，后台刷新失败仍保留已加载的可读名称与参数标签
      const cachedClient = createAppQueryClient();
      cachedClient.setQueryData(queryKeys.providers.state(), { status: "ready", providers: [provider] });
      cachedClient.setQueryData(queryKeys.providers.models("video"), [catalogModel()]);
      providerSpy.mockRejectedValue(new Error("background refresh failed"));
      modelSpy.mockResolvedValue([catalogModel()]);
      await cleanupDom();
      const cachedView = await render(
        <QueryClientProvider client={cachedClient}>
          <MetadataPanel metadata={meta()} {...basePanel} />
        </QueryClientProvider>,
      );
      await flushMicrotasks(2);
      expect(facts()).toContain("MiniMax 主账号");
      expect(facts()).toContain("海螺视频 2.3");
      has(cachedView, "viewer-parameter-duration", "5 秒");
      expect(cachedView.queryTestID("viewer-metadata-degradation")).toBeNull();
      cachedClient.clear();
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
      providerSpy.mockRestore();
      modelSpy.mockRestore();
    }
  });

  test("MediaViewer shows retry prompt when audio waveform origin fails and retries on click", async () => {
    let attempts = 0;
    const regSpy = spyOn(mediaOrigin, "ensureMediaOrigin").mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("origin register failed");
    });
    try {
      const view = await openViewer(
        {
          kind: "audio",
          media: makeMediaPreview({
            name: "测试音频.mp3",
            mime_type: "audio/mpeg",
            media_url: "/versions/audio.mp3",
            size_bytes: 128,
            duration_ms: 4000,
          }),
          versions: undefined,
        },
        { versionSwitchFlow: undefined },
      );
      expect(attempts).toBe(1);
      has(view, "viewer-waveform-error", "origin register failed");
      expect(view.queryTestID("viewer-audio-waveform")).toBeNull();

      await click(view.byTestID("viewer-waveform-retry"));
      await flushMicrotasks(2);
      expect(attempts).toBe(2);
      expect(view.queryTestID("viewer-waveform-error")).toBeNull();
      expect(view.queryTestID("viewer-audio-waveform")).not.toBeNull();
    } finally {
      regSpy.mockRestore();
    }
  });

  test("MetadataPanel wraps long apply-config failure feedback instead of truncating", async () => {
    const longError = `写入配置失败_${"长错误详情片段".repeat(20)}`;
    const view = await render(
      <MetadataPanel
        metadata={meta()}
        previews={{}}
        error=""
        kind="video"
        applyControl={{
          applying: false,
          disabled: false,
          feedback: longError,
          failed: true,
          onApply: () => {},
        }}
      />,
    );
    await flushMicrotasks(2);
    const feedback = view.byTestID("viewer-apply-feedback");
    expect(feedback.textContent).toBe(longError);
    expect(feedback.getAttribute("role")).toBe("alert");
    expect(feedback.className).toContain("[overflow-wrap:anywhere]");
    expect(feedback.className).not.toContain("truncate");
  });

  test("auto-clears success feedback at 3200ms, resets on second success, keeps failures persistent, and supports modal undo/reload", async () => {
    const clock = installFakeClock();
    const applyCalls: string[] = [];
    let nextApply: () => Promise<VersionApplyOutcome> = async () => ({
      status: "applied",
      message: "已应用配置",
    });
    let activeReceipt: ViewerVersionApplyFeedback["activeReceipt"] = {
      id: "r-1",
      kind: "apply-config-only",
      nodeID: "node",
      versionID: "v1",
      versionNumber: 1,
      undoCommandID: "cmd-1",
    };
    let reloadErr: VersionApplyError | null = null;
    const undoCalls: string[] = [];
    const retryCalls: string[] = [];
    const buildFeedback = (): ViewerVersionApplyFeedback => ({
      activeReceipt,
      undoingReceipt: false,
      onUndoReceipt: async () => {
        undoCalls.push(activeReceipt?.id ?? "");
        activeReceipt = null;
        return { ok: true, message: "已撤销本次应用" };
      },
      versionApplyError: reloadErr,
      reloadingError: false,
      undoingError: false,
      onRetryReload: async (target) => {
        retryCalls.push(target.id ?? "");
        reloadErr = null;
        activeReceipt = target.pendingReceipt;
        return { ok: true, message: "已应用 V2 配置" };
      },
      onUndoError: async (target) => {
        undoCalls.push(target.id ?? "");
        reloadErr = null;
        return { ok: true, message: "已撤销本次应用" };
      },
    });

    const view = await openViewer(
      { metadataOpen: true },
      {
        versionSwitchFlow: undefined,
        onApplyVersionConfig: async (id) => (applyCalls.push(id), nextApply()),
        versionApplyFeedback: buildFeedback(),
      },
    );
    expect(view.byTestID("viewer-apply-config").textContent).toContain("应用配置");
    expect(view.byTestID("viewer-apply-config").textContent).not.toContain("草稿");

    // 首次成功 3200ms 自动清除，且第二次成功重置计时
    await click(view.byTestID("viewer-apply-config"));
    await flushMicrotasks(2);
    expect(view.byTestID("viewer-apply-feedback").textContent).toBe("已应用配置");
    expect(view.byTestID("viewer-apply-feedback").getAttribute("role")).toBe("status");
    expect(view.queryTestID("viewer-apply-undo")).not.toBeNull();
    await clock.advance(2000);
    expect(view.byTestID("viewer-apply-feedback").textContent).toBe("已应用配置");

    await click(view.byTestID("viewer-apply-config"));
    await flushMicrotasks(2);
    await clock.advance(2000);
    expect(view.byTestID("viewer-apply-feedback").textContent).toBe("已应用配置");
    await clock.advance(1250);
    expect(view.queryTestID("viewer-apply-feedback")).toBeNull();
    expect(view.queryTestID("viewer-apply-undo")).not.toBeNull();

    // 撤销回执清除按钮并显示 3200ms 撤销提示
    await click(view.byTestID("viewer-apply-undo"));
    await view.rerender(
      <MediaViewer
        value={{
          nodeID: "node",
          source: "project-asset",
          assetID: "asset-v1",
          kind: "image",
          media: preview("版本 1"),
          versionID: "v1",
          selectedVersionID: "v2",
          versions: [ver("v1", 1), ver("v2", 2)],
          metadataOpen: true,
        }}
        close={() => {}}
        exportMedia={() => {}}
        exportState={{ status: "idle" }}
        onApplyVersionConfig={async (id) => (applyCalls.push(id), nextApply())}
        versionApplyFeedback={buildFeedback()}
      />,
    );
    await flushMicrotasks(2);
    expect(undoCalls).toEqual(["r-1"]);
    expect(view.queryTestID("viewer-apply-undo")).toBeNull();
    expect(view.byTestID("viewer-apply-feedback").textContent).toBe("已撤销本次应用");
    await clock.advance(3250);
    expect(view.queryTestID("viewer-apply-feedback")).toBeNull();

    // 取消保持静默，不清除既有回执
    activeReceipt = {
      id: "r-keep",
      kind: "apply-config-only",
      nodeID: "node",
      versionID: "v1",
      versionNumber: 1,
      undoCommandID: "cmd-keep",
    };
    nextApply = async () => ({ status: "cancelled", message: "已取消应用配置" });
    await click(view.byTestID("viewer-apply-config"));
    await flushMicrotasks(2);
    expect(view.queryTestID("viewer-apply-feedback")).toBeNull();

    // 失败提示常驻超过 3200ms，直至重试或切换版本才清空
    nextApply = async () => ({ status: "write-failed", message: "配置写入失败" });
    await click(view.byTestID("viewer-apply-config"));
    await flushMicrotasks(2);
    expect(view.byTestID("viewer-apply-feedback").getAttribute("role")).toBe("alert");
    expect(view.byTestID("viewer-apply-feedback").textContent).toBe("配置写入失败");
    await clock.advance(5000);
    expect(view.byTestID("viewer-apply-feedback").textContent).toBe("配置写入失败");
    await pressStage(view, "ArrowRight");
    expect(view.queryTestID("viewer-apply-feedback")).toBeNull();

    // reload-failed 在查看器内提供重新读取画布与撤销入口，切版本清空且其它节点不串显
    reloadErr = {
      id: "err-reload-1",
      kind: "reload-failed",
      nodeID: "node",
      versionID: "v2",
      versionNumber: 2,
      message: "配置已写入，但画布重读失败：连接超时",
      pendingReceipt: {
        kind: "apply-config-only",
        nodeID: "node",
        versionID: "v2",
        versionNumber: 2,
        undoCommandID: "cmd-r2",
      },
    };
    const reloadView = await openViewer(
      { versionID: "v2", metadataOpen: true },
      {
        versionSwitchFlow: undefined,
        onApplyVersionConfig: async () => ({
          status: "reload-failed",
          message: "配置已写入，但画布重读失败：连接超时",
        }),
        versionApplyFeedback: buildFeedback(),
      },
    );
    expect(reloadView.byTestID("viewer-apply-feedback").textContent).toContain("画布重读失败");
    expect(reloadView.queryTestID("viewer-retry-reload")).not.toBeNull();
    expect(reloadView.queryTestID("viewer-reload-undo")).not.toBeNull();
    await click(reloadView.byTestID("viewer-retry-reload"));
    await flushMicrotasks(2);
    expect(retryCalls).toEqual(["err-reload-1"]);
    expect(reloadView.byTestID("viewer-apply-feedback").textContent).toBe("已应用 V2 配置");
    expect(reloadView.byTestID("viewer-apply-feedback").getAttribute("role")).toBe("status");

    // 节点不匹配的回执与错误不透出到当前查看器，OverwriteDialog 去草稿化文案验证
    const otherView = await openViewer(
      { nodeID: "other-node", versionID: "v2", metadataOpen: true },
      { versionSwitchFlow: undefined, versionApplyFeedback: buildFeedback() },
    );
    expect(otherView.queryTestID("viewer-apply-undo")).toBeNull();

    const dlgView = await render(
      <ConfigOverwriteDialog
        preview={{
          sourceLabel: "版本 V2",
          beforeModel: {
            providerID: "p",
            providerLabel: "P",
            modelID: "m",
            modelLabel: "M",
            inputMode: "i",
            inputModeLabel: "I",
          },
          afterModel: {
            providerID: "p",
            providerLabel: "P",
            modelID: "m",
            modelLabel: "M",
            inputMode: "i",
            inputModeLabel: "I",
          },
          modelChanged: false,
          promptBefore: "旧",
          promptAfter: "新",
          promptChanged: true,
          changedParameterKeys: [],
          preservedWireCount: 0,
          replaced: [],
          added: [],
          skipped: [],
        }}
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    const dlgText = dlgView.byTestID("config-overwrite-dialog").textContent ?? "";
    expect(dlgText).toContain("覆盖当前配置？");
    expect(dlgText).toContain("应用版本 V2会改写当前配置");
    expect(dlgText).not.toContain("草稿");
    expect(
      dlgView.byTestID("config-overwrite-dialog").querySelector('[aria-label="配置变更摘要"]'),
    ).not.toBeNull();
  });

  test("does not leak late V1 receipt or reload-failed error onto V2 after switching versions", async () => {
    const v1Pending = Promise.withResolvers<VersionApplyOutcome>();
    let sharedFeedback: ViewerVersionApplyFeedback = {
      activeReceipt: null,
      undoingReceipt: false,
      onUndoReceipt: async () => ({ ok: true, message: "" }),
      versionApplyError: null,
      reloadingError: false,
      undoingError: false,
      onRetryReload: async () => ({ ok: true, message: "" }),
      onUndoError: async () => ({ ok: true, message: "" }),
    };

    const view = await openViewer(
      { metadataOpen: true },
      {
        versionSwitchFlow: undefined,
        onApplyVersionConfig: () => v1Pending.promise,
        versionApplyFeedback: sharedFeedback,
      },
    );

    await click(view.byTestID("viewer-apply-config"));
    await pressStage(view, "ArrowRight");
    expect(textOf(view, "viewer-version-status")).toContain("V2 / 共 2 版");

    // V1 迟到成功回执到达（带 versionID: "v1"），绝不串显到 V2 行内
    sharedFeedback = {
      ...sharedFeedback,
      activeReceipt: {
        id: "r-v1",
        kind: "apply-config-only",
        nodeID: "node",
        versionID: "v1",
        versionNumber: 1,
        undoCommandID: "cmd-v1",
      },
    };
    v1Pending.resolve({ status: "applied", message: "已应用配置" });
    await view.rerender(
      <MediaViewer
        value={{
          nodeID: "node",
          source: "project-asset",
          assetID: "asset-v1",
          kind: "image",
          media: preview("版本 1"),
          versionID: "v1",
          selectedVersionID: "v2",
          versions: [ver("v1", 1), ver("v2", 2)],
          metadataOpen: true,
        }}
        close={() => {}}
        exportMedia={() => {}}
        exportState={{ status: "idle" }}
        onApplyVersionConfig={() => v1Pending.promise}
        versionApplyFeedback={sharedFeedback}
      />,
    );
    await flushMicrotasks(2);
    expect(view.queryTestID("viewer-apply-undo")).toBeNull();
    expect(view.queryTestID("viewer-apply-feedback")).toBeNull();

    // V1 迟到重读失败错误到达（带 versionID: "v1"），同样绝不串显到 V2 行内
    sharedFeedback = {
      ...sharedFeedback,
      activeReceipt: null,
      versionApplyError: {
        id: "err-v1",
        kind: "reload-failed",
        nodeID: "node",
        versionID: "v1",
        versionNumber: 1,
        message: "配置已写入，但画布重读失败：连接超时",
        pendingReceipt: {
          kind: "apply-config-only",
          nodeID: "node",
          versionID: "v1",
          versionNumber: 1,
          undoCommandID: "cmd-v1",
        },
      },
    };
    await view.rerender(
      <MediaViewer
        value={{
          nodeID: "node",
          source: "project-asset",
          assetID: "asset-v1",
          kind: "image",
          media: preview("版本 1"),
          versionID: "v1",
          selectedVersionID: "v2",
          versions: [ver("v1", 1), ver("v2", 2)],
          metadataOpen: true,
        }}
        close={() => {}}
        exportMedia={() => {}}
        exportState={{ status: "idle" }}
        onApplyVersionConfig={() => v1Pending.promise}
        versionApplyFeedback={sharedFeedback}
      />,
    );
    await flushMicrotasks(2);
    expect(view.queryTestID("viewer-retry-reload")).toBeNull();
    expect(view.queryTestID("viewer-reload-undo")).toBeNull();
    expect(view.queryTestID("viewer-apply-feedback")).toBeNull();

    // 切回 V1 时，V1 自身的重读失败与恢复按钮必须正常可见（不被 suppressedErrorID 误伤）
    await pressStage(view, "ArrowLeft");
    expect(textOf(view, "viewer-version-status")).toContain("V1 / 共 2 版");
    expect(view.byTestID("viewer-apply-feedback").textContent).toContain("画布重读失败");
    expect(view.queryTestID("viewer-retry-reload")).not.toBeNull();
    expect(view.queryTestID("viewer-reload-undo")).not.toBeNull();
  });

  test("does not match prompt feedback without versionID onto historical version rows in viewer", async () => {
    const promptFeedback: ViewerVersionApplyFeedback = {
      activeReceipt: {
        id: "r-prompt",
        kind: "apply-saved-prompt",
        nodeID: "node",
        promptName: "测试",
        undoCommandID: "cmd-prompt",
      },
      undoingReceipt: false,
      onUndoReceipt: async () => ({ ok: true, message: "" }),
      versionApplyError: {
        id: "err-prompt",
        kind: "reload-failed",
        nodeID: "node",
        message: "配置已写入，但画布重读失败：连接超时",
        pendingReceipt: {
          kind: "apply-saved-prompt",
          nodeID: "node",
          promptName: "测试",
          undoCommandID: "cmd-prompt",
        },
      },
      reloadingError: false,
      undoingError: false,
      onRetryReload: async () => ({ ok: true, message: "" }),
      onUndoError: async () => ({ ok: true, message: "" }),
    };

    const view = await openViewer(
      { metadataOpen: true },
      {
        versionSwitchFlow: undefined,
        onApplyVersionConfig: appliedOk,
        versionApplyFeedback: promptFeedback,
      },
    );
    expect(view.queryTestID("viewer-apply-undo")).toBeNull();
    expect(view.queryTestID("viewer-retry-reload")).toBeNull();
    expect(view.queryTestID("viewer-reload-undo")).toBeNull();
    expect(view.queryTestID("viewer-apply-feedback")).toBeNull();
  });

  test("renders structured archived prompt pills, cross-highlights direct inputs on hover/focus, and copies readable text", async () => {
    await cleanupDom();
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
    const metadata: AssetMetadata = meta({
      prompt: [
        { type: "text", text: "镜头参考 " },
        { type: "ref", slot_index: 0, fallback_label: "旧名" },
        { type: "text", text: " 与脚本 " },
        { type: "ref", slot_index: 1, fallback_label: "氛围脚本" },
        { type: "text", text: " 排除 " },
        { type: "ref", slot_index: 2, fallback_label: "已删角色" },
        { type: "text", text: " 以及 " },
        { type: "ref", slot_index: -1, fallback_label: "未保留附件" },
      ],
      inputs: [
        {
          slot_index: 0,
          role: "reference",
          kind: "image",
          name: "主角设定-V1.png",
          input_asset_id: "img-1",
          input_blob_id: "blob-1",
          removed: false,
        },
        {
          slot_index: 1,
          role: "reference",
          kind: "text",
          name: "",
          input_asset_id: "txt-1",
          input_blob_id: "",
          removed: false,
        },
        {
          slot_index: 2,
          role: "reference",
          kind: "image",
          name: "已删角色.png",
          input_asset_id: "img-2",
          input_blob_id: "blob-2",
          removed: true,
        },
      ],
    });
    const view = await render(
      <QueryClientProvider client={createAppQueryClient()}>
        <MetadataPanel metadata={metadata} previews={{}} error="" kind="video" />
      </QueryClientProvider>,
    );
    await flushMicrotasks(2);

    // 有效媒体引用显示去扩展名归档素材名，空名文本引用显示冻结 fallback_label，均无冗余 title
    const ref0 = view.byTestID("viewer-prompt-ref-0");
    const ref1 = view.byTestID("viewer-prompt-ref-1");
    expect(ref0.textContent).toBe("@主角设定-V1");
    expect(ref0.getAttribute("title")).toBeNull();
    expect(ref1.textContent).toBe("@氛围脚本");
    expect(ref1.getAttribute("title")).toBeNull();

    // 已移除与 detached 引用渲染失效态红标并保留冻结可读名
    const invalidRefs = Array.from(
      view.container.querySelectorAll('[data-testid="viewer-prompt-ref-invalid"]'),
    );
    expect(invalidRefs.map((el) => el.textContent)).toEqual(["@已删角色", "@未保留附件"]);
    expect(invalidRefs.every((el) => el.getAttribute("data-invalid") === "true")).toBe(true);

    // 悬停与键盘聚焦均联动高亮对应直接输入条目
    const row0 = view.byTestID("metadata-input-0");
    const row1 = view.byTestID("metadata-input-1");
    expect(row0.getAttribute("data-highlighted")).toBeNull();
    act(() => {
      ref0.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(row0.getAttribute("data-highlighted")).toBe("true");
    expect(row1.getAttribute("data-highlighted")).toBeNull();
    act(() => {
      ref0.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(row0.getAttribute("data-highlighted")).toBeNull();

    act(() => {
      ref1.focus();
    });
    expect(row1.getAttribute("data-highlighted")).toBe("true");
    act(() => {
      ref1.blur();
    });
    expect(row1.getAttribute("data-highlighted")).toBeNull();

    // 复制提示词复制人类可读文本，而非原始 JSON
    await click(view.byTestID("viewer-copy-prompt"));
    await flushMicrotasks(1);
    expect(copied).toEqual(["镜头参考 @主角设定-V1 与脚本 @氛围脚本 排除 @已删角色 以及 @未保留附件"]);
  });
});
