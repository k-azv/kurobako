import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { act, useRef, useState } from "react";
import type { VersionApplyOutcome, ViewerVersionApplyFeedback } from "@/components/shared/workspaceContracts";
import { MediaViewer, MediaViewerStageMenu, type ViewerStageMenuState } from "@/features/media/MediaViewer";
import { MetadataPanel } from "@/features/media/mediaViewerMetadata";
import * as mediaOrigin from "@/lib/mediaOrigin";
import { resetLocaleForTest, setLocaleForTest, useLocale } from "@/lib/i18n";
import { Assets, Generation, type AssetMetadata, type NodeVersion } from "@/mygo";
import { cleanupDom, click, flushMicrotasks, pressKey, render, type RenderedView } from "./helpers/dom";
import { makeMediaPreview, makeProvider, makeVersion } from "./helpers/factories";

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

const baseMeta: AssetMetadata = {
  asset_id: "asset-v1", project_id: "project", provider_id: "provider-1", model_id: "model-1", input_mode: "reference",
  prompt: [], params_json: "{}", created_at: 0, inputs: [],
};

function makeVideoPreview() {
  return makeMediaPreview({ name: "", mime_type: "video/mp4", media_url: "/versions/video.mp4", size_bytes: 1024 * 1024 * 1.5, width: 1920, height: 1080, fps: 23.976, duration_ms: 65000 });
}

function makeVersionMedia(versionNumber: number): NodeVersion {
  return makeVersion({ id: `v${versionNumber}`, version_number: versionNumber, created_at: versionNumber, media: { ...makeVideoPreview(), media_url: `/versions/v${versionNumber}.mp4` } });
}

const switchFlow = {
  onRequestSwitchVersion: async () => ({ apply: null }),
  onPreviewVersionConfig: async () => ({ basis: { revision: 0, wire_signature: "[]" }, preview: null, versionNumber: 1 }),
  onRetryVersionConfig: async () => ({ status: "applied" as const, message: "" }),
  onRetryVersionCanvasReload: async () => ({ status: "applied" as const, message: "" }),
};

function viewerElement(
  overrides: Partial<Parameters<typeof MediaViewer>[0]["value"]> = {},
  props: Partial<Omit<Parameters<typeof MediaViewer>[0], "value">> = {},
) {
  return (
    <MediaViewer
      value={{ nodeID: "node", source: "project-asset", assetID: "asset-v1", kind: "video", media: makeVideoPreview(), versionID: "v1", selectedVersionID: "v2", versions: [makeVersionMedia(1), makeVersionMedia(2)], ...overrides }}
      close={noop} exportMedia={noop} exportState={{ status: "idle" }} versionSwitchFlow={switchFlow} {...props}
    />
  );
}

function imageViewerElement(
  overrides: Partial<Parameters<typeof MediaViewer>[0]["value"]> = {},
  props: Partial<Omit<Parameters<typeof MediaViewer>[0], "value">> = {},
) {
  return viewerElement(
    { kind: "image", media: makeMediaPreview({ name: "Shot.png", media_url: "/versions/shot.png" }), versions: undefined, versionID: "v1", selectedVersionID: "v1", ...overrides },
    { versionSwitchFlow: undefined, ...props },
  );
}

function audioViewerElement(media: ReturnType<typeof makeMediaPreview>) {
  return viewerElement({ kind: "audio", media, versions: undefined, versionID: "v1" }, { versionSwitchFlow: undefined });
}

describe("media viewer and metadata bilingual rendering", () => {
  test("MediaViewer localizes chrome, version preview, specs, and switches live", async () => {
    setLocaleForTest("en");
    const metadataSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(baseMeta);
    try {
      const view = await render(viewerElement());
      await flushMicrotasks(3);
      expectAttr(view.byTestID("media-viewer"), "aria-label", "Media viewer");
      expect(view.byRole("heading", "Media Asset")).not.toBeNull();
      expectAttr(view.byTestID("viewer-video-play"), "aria-label", "Play video");
      expectAttr(view.byTestID("viewer-video-scrubber").querySelector('input[type="range"]'), "aria-label", "Video progress");
      expect(view.byTestID("viewer-specs").textContent).toBe("1920×1080 · 23.98 fps · 1:05 · 1.5 MB");
      expect(view.byTestID("viewer-version-status").textContent).toBe("V1 / 2 versions");
      expect(view.byRole("group", "Version quick preview")).not.toBeNull();
      expectAttr(view.byTestID("viewer-version-previous"), "aria-label", "Previous version");
      expect(view.byTestID("viewer-use-version").textContent).toBe("Select This Version");
      expect(view.byRole("button", "Save As").getAttribute("title")).toBeNull();
      expect(view.byTestID("media-viewer").textContent).not.toMatch(CJK);
      await pressKey(view.byTestID("media-viewer-stage"), "ArrowRight");
      await flushMicrotasks();
      expectText(view.byTestID("viewer-version-status"), "V2 / 2 versions");
      expect(view.byTestID("viewer-version-selected").textContent).toBe("Selected");
      expect(view.queryTestID("viewer-use-version")).toBeNull();
      await switchLocale("zh-Hans");
      expectAttr(view.byTestID("media-viewer"), "aria-label", "媒体查看器");
      expect(view.byRole("heading", "媒体素材")).not.toBeNull();
      expectAttr(view.byTestID("viewer-video-play"), "aria-label", "播放视频");
      expect(view.byTestID("viewer-specs").textContent).toBe("1920×1080 · 23.98 fps · 1:05 · 1.5 MB");
      expectText(view.byTestID("viewer-version-status"), "V2 / 共 2 版");
      expect(view.byTestID("viewer-version-selected").textContent).toBe("当前选用");
      expectAttr(view.byTestID("viewer-version-previous"), "aria-label", "上一版");
      expect(view.byRole("button", "关闭").getAttribute("title")).toBeNull();
      await view.unmount();
      await switchLocale("en");
      await cleanupDom();
      const singleView = await render(viewerElement({ versions: [makeVersionMedia(1)], selectedVersionID: "v1" }));
      await flushMicrotasks(3);
      expectText(singleView.byTestID("viewer-version-status"), "V1 / 1 version");
      await switchLocale("zh-Hans");
      expectText(singleView.byTestID("viewer-version-status"), "V1 / 共 1 版");
    } finally {
      metadataSpy.mockRestore();
    }
  });

  test("MediaViewerStageMenu localizes actions and updates while open", async () => {
    function Harness({ exportBusy = false }: { exportBusy?: boolean }) {
      const { messages } = useLocale();
      const trigger = useRef<HTMLButtonElement>(null);
      const [menu, setMenu] = useState<ViewerStageMenuState | null>(null);
      const [metadataOpen, setMetadataOpen] = useState(false);
      const anchor = { kind: "point" as const, x: 20, y: 24 };
      const infoMenuLabel = metadataOpen
        ? messages.viewerActionHideMetadata()
        : messages.viewerActionShowMetadata();
      return (
        <>
          <button ref={trigger} type="button" data-testid="stage-trigger" onClick={() => setMenu({ anchor, returnFocus: trigger.current })}>Stage</button>
          {menu ? (
            <MediaViewerStageMenu menu={menu} metadataAvailable infoMenuLabel={infoMenuLabel} exportBusy={exportBusy}
              onClose={() => setMenu(null)} onExport={noop} onToggleMetadata={() => setMetadataOpen((current) => !current)} />
          ) : null}
        </>
      );
    }
    setLocaleForTest("en");
    await cleanupDom();
    const view = await render(<Harness />);
    await click(view.byTestID("stage-trigger"));
    await flushMicrotasks(2);
    const menu = view.byTestID("viewer-stage-menu");
    expectAttr(menu, "aria-label", "Media viewer menu");
    expect(view.byTestID("viewer-stage-export").textContent).toBe("Save As");
    expect(view.byTestID("viewer-stage-metadata").textContent).toBe("Show Asset Metadata");
    await switchLocale("zh-Hans");
    expectAttr(menu, "aria-label", "媒体查看器菜单");
    expect(view.byTestID("viewer-stage-metadata").textContent).toBe("显示生成信息");
    await click(view.byTestID("viewer-stage-metadata"));
    await flushMicrotasks();
    await click(view.byTestID("stage-trigger"));
    await flushMicrotasks(2);
    expect(view.byTestID("viewer-stage-metadata").textContent).toBe("隐藏生成信息");
    await pressKey(document.activeElement!, "Escape");
    await flushMicrotasks(2);
    await switchLocale("en");
    await cleanupDom();
    const busy = await render(<Harness exportBusy />);
    await click(busy.byTestID("stage-trigger"));
    await flushMicrotasks(2);
    expect(busy.byTestID("viewer-stage-export").textContent).toBe("Saving...");
    expect(busy.byTestID("viewer-stage-export").hasAttribute("data-disabled")).toBe(true);
    await switchLocale("zh-Hans");
    expect(busy.byTestID("viewer-stage-export").textContent).toBe("正在保存…");
  });

  test("audio waveform and image failures localize with retry and live locale switches", async () => {
    setLocaleForTest("en");
    const metadataSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(baseMeta);
    const originSpy = spyOn(mediaOrigin, "ensureMediaOrigin")
      .mockRejectedValueOnce(new Error("Network error")).mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("")).mockResolvedValue(undefined);
    try {
      const audioMedia = makeMediaPreview({ name: "Voice.mp3", mime_type: "audio/mpeg", media_url: "/versions/voice.mp3", size_bytes: 128, duration_ms: 4000 });
      const audioView = await render(audioViewerElement(audioMedia));
      await flushMicrotasks(3);
      expectText(audioView.byTestID("viewer-waveform-error"), "Failed to initialize waveform: Network error");
      expectAttr(audioView.byTestID("viewer-audio-play"), "aria-label", "Play audio");
      expect(audioView.queryTestID("viewer-audio-waveform")).toBeNull();
      await switchLocale("zh-Hans");
      expectText(audioView.byTestID("viewer-waveform-error"), "波形初始化失败：Network error");
      expect(audioView.byTestID("viewer-waveform-retry").textContent).toBe("点击重试");
      expectAttr(audioView.byTestID("viewer-audio-play"), "aria-label", "播放音频");
      expectAttr(audioView.byTestID("viewer-audio-scrubber").querySelector('input[type="range"]'), "aria-label", "音频进度");
      await click(audioView.byTestID("viewer-waveform-retry"));
      await flushMicrotasks(3);
      expect(audioView.queryTestID("viewer-waveform-error")).toBeNull();
      expect(audioView.queryTestID("viewer-audio-waveform")).not.toBeNull();
      await audioView.unmount();
      await switchLocale("en");
      await cleanupDom();
      const noReasonView = await render(audioViewerElement(audioMedia));
      await flushMicrotasks(3);
      expectText(noReasonView.byTestID("viewer-waveform-error"), "Failed to initialize waveform");
      await switchLocale("zh-Hans");
      expectText(noReasonView.byTestID("viewer-waveform-error"), "波形初始化失败");
      await noReasonView.unmount();
      const imageMedia = makeMediaPreview({ name: "", mime_type: "image/png", media_url: "/versions/image.png", size_bytes: 256, width: 640, height: 360 });
      const imageElement = () => viewerElement({ kind: "image", media: imageMedia, versions: undefined, versionID: "v1" }, { versionSwitchFlow: undefined });
      await switchLocale("en");
      await cleanupDom();
      const imageView = await render(imageElement());
      await flushMicrotasks(3);
      const image = imageView.byTestID("media-viewer-stage").querySelector("img");
      expectAttr(image, "alt", "Image asset");
      await act(async () => { image?.dispatchEvent(new Event("error")); });
      await flushMicrotasks();
      expect(imageView.byTestID("media-viewer-stage").querySelector('[role="alert"]')?.textContent).toBe("Failed to load image");
      await switchLocale("zh-Hans");
      expectAttr(imageView.byTestID("media-viewer-stage").querySelector("img"), "alt", "图片素材");
      await imageView.unmount();
      await cleanupDom();
      const imageViewZh = await render(imageElement());
      await flushMicrotasks(3);
      const imageZh = imageViewZh.byTestID("media-viewer-stage").querySelector("img");
      await act(async () => { imageZh?.dispatchEvent(new Event("error")); });
      await flushMicrotasks();
      expect(imageViewZh.byTestID("media-viewer-stage").querySelector('[role="alert"]')?.textContent).toBe("图片加载失败");
    } finally {
      metadataSpy.mockRestore();
      originSpy.mockRestore();
    }
  });

  test("MetadataPanel localizes facts, parameters, prompt refs, raw info, and direct inputs live", async () => {
    setLocaleForTest("en");
    const provider = makeProvider({
      id: "provider-1", name: "MiniMax Main", preset_id: "minimax", site_id: "cn", effective_base_url: "https://api.minimaxi.com",
      models: [{
        model_id: "model-1", display_name: "Hailuo Video 2.3", node_kind: "video", source: "builtin", enabled: true, configured: true,
        binding: "model/minimax/MiniMax-Hailuo-2.3", binding_status: "resolved", binding_display_name: "MiniMax-Hailuo-2.3",
        stale: false, can_configure: true, can_delete: false,
      }],
    });
    const providerSpy = spyOn(Generation, "getProvidersState").mockResolvedValue({ status: "ready", providers: [provider] });
    const copied: string[] = [];
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => void copied.push(text) } });
    const metadata: AssetMetadata = {
      ...baseMeta,
      prompt: [{ type: "text", text: "Shot " }, { type: "ref", slot_index: 0, fallback_label: "old" }, { type: "text", text: " with " }, { type: "ref", slot_index: -1, fallback_label: "" }],
      params_json: JSON.stringify({ duration: "5", aspect_ratio: "adaptive", format: "mp3", prompt_optimizer: "true", custom_flag: "精确值" }),
      inputs: [
        { slot_index: 0, role: "reference", kind: "image", name: "Hero shot.png", input_asset_id: "img-1", input_blob_id: "blob-1", removed: false },
        { slot_index: 1, role: "reference", kind: "image", name: "", input_asset_id: "img-2", input_blob_id: "blob-2", removed: true },
        { slot_index: 2, role: "reference", kind: "text", name: "", input_asset_id: "txt-1", input_blob_id: "", removed: false },
      ],
    };
    try {
      const view = await render(<MetadataPanel metadata={metadata} previews={{}} error="" kind="video" />);
      await flushMicrotasks(3);
      const panel = () => view.byTestID("viewer-metadata-panel");
      expectAttr(panel(), "aria-label", "Asset Metadata");
      expectText(view.byTestID("viewer-metadata-facts"), "Model", "Provider", "Input Mode", "MiniMax Main", "Hailuo Video 2.3", "Reference Generation");
      expectText(view.byTestID("viewer-parameter-duration"), "5s");
      expectText(view.byTestID("viewer-parameter-aspect_ratio"), "Adaptive");
      expectText(view.byTestID("viewer-parameter-format"), "Audio format", "mp3");
      expectText(view.byTestID("viewer-parameter-prompt_optimizer"), "Prompt Optimizer", "prompt_optimizer", "On", "true");
      expectText(view.byTestID("viewer-parameter-custom_flag"), "精确值");
      expect(view.byTestID("viewer-prompt-ref-0").textContent).toBe("@Hero shot");
      const invalidRef = view.byTestID("viewer-prompt-ref-invalid");
      expect(invalidRef.textContent).toBe("@Invalid reference");
      expect(invalidRef.getAttribute("title")).toBeNull();
      expectAttr(view.byTestID("viewer-copy-prompt"), "aria-label", "Copy prompt");
      expectText(view.byTestID("viewer-raw-info"), "Raw Info / JSON", "Provider ID");
      expectAttr(view.byTestID("viewer-raw-info").querySelector("pre"), "aria-label", "Raw parameter JSON");
      expect(view.byTestID("viewer-copy-raw-json").textContent).toBe("Copy Raw JSON");
      expectText(view.byTestID("metadata-input-0"), "Image · Reference · Slot 1");
      expectText(view.byTestID("metadata-input-removed-1"), "Unnamed input", "Image · Reference · Slot 2", "Removed (unavailable)");
      expectText(view.byTestID("metadata-input-2"), "Text · Reference · Slot 3");
      await click(view.byTestID("viewer-copy-prompt"));
      await flushMicrotasks();
      expect(copied).toEqual(["Shot @Hero shot with @Invalid reference"]);
      expect(view.byTestID("viewer-copy-prompt").textContent).toBe("Copied");
      await switchLocale("zh-Hans");
      expectAttr(panel(), "aria-label", "生成信息");
      expectText(view.byTestID("viewer-metadata-facts"), "模型", "供应商", "输入模式", "参考生成");
      expectText(view.byTestID("viewer-parameter-duration"), "5 秒");
      expectText(view.byTestID("viewer-parameter-aspect_ratio"), "自适应");
      expectText(view.byTestID("viewer-parameter-format"), "音频格式", "mp3");
      expectText(view.byTestID("viewer-parameter-prompt_optimizer"), "提示词优化", "prompt_optimizer", "开启", "true");
      expect(panel().querySelector("caption")?.textContent).toBe("生成参数");
      expect(view.byTestID("viewer-prompt-ref-invalid").textContent).toBe("@已失效参考");
      expectAttr(view.byTestID("viewer-copy-prompt"), "aria-label", "复制提示词");
      expect(view.byTestID("viewer-copy-prompt").textContent).toBe("已复制");
      expect(view.byTestID("viewer-copy-raw-json").textContent).toBe("复制原始 JSON");
      expectText(view.byTestID("metadata-input-0"), "图片 · 参考 · 槽位 1");
      expectText(view.byTestID("metadata-input-removed-1"), "未命名输入", "图片 · 参考 · 槽位 2", "已移除（不可用）");
      expectText(view.byTestID("metadata-input-2"), "文本 · 参考 · 槽位 3");
    } finally {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: originalClipboard });
      providerSpy.mockRestore();
    }
  });

  test("MetadataPanel localizes degraded catalog states, parse errors, and empty states", async () => {
    setLocaleForTest("en");
    const provider = makeProvider({
      id: "provider-1", name: "MiniMax Main", preset_id: "minimax", site_id: "cn", effective_base_url: "https://api.minimaxi.com",
      models: [{
        model_id: "model-1", display_name: "Hailuo Video 2.3", node_kind: "video", source: "builtin", enabled: true, configured: true,
        binding: "model/minimax/MiniMax-Hailuo-2.3", binding_status: "resolved", binding_display_name: "MiniMax-Hailuo-2.3",
        stale: false, can_configure: true, can_delete: false,
      }],
    });
    const retiredProvider = makeProvider({ id: "provider-1", name: "MiniMax Main", preset_id: "minimax", site_id: "cn", effective_base_url: "https://api.minimaxi.com", models: [] });
    const providerSpy = spyOn(Generation, "getProvidersState").mockResolvedValue({ status: "ready", providers: [] });
    const renderPanel = async (metadata: AssetMetadata) => {
      await cleanupDom();
      const view = await render(<MetadataPanel metadata={metadata} previews={{}} error="" kind="video" />);
      await flushMicrotasks(3);
      return view;
    };
    const facts = (view: RenderedView, ...fragments: string[]) => expectText(view.byTestID("viewer-metadata-facts"), ...fragments);
    const degradation = (view: RenderedView) => view.byTestID("viewer-metadata-degradation").textContent;
    try {
      const unrecorded = await renderPanel({ ...baseMeta, provider_id: "", input_mode: "" });
      facts(unrecorded, "Provider not recorded", "Model name unavailable", "Input mode not recorded");
      await switchLocale("zh-Hans");
      facts(unrecorded, "未记录供应商", "无法解析模型名称", "未记录输入模式");
      await switchLocale("en");
      const deleted = await renderPanel(baseMeta);
      facts(deleted, "Deleted provider", "Model unavailable");
      expect(degradation(deleted)).toBe("Provider deleted: model name unavailable, raw IDs preserved");
      await switchLocale("zh-Hans");
      facts(deleted, "已删除供应商", "模型随之不可用");
      expect(degradation(deleted)).toBe("已删除供应商：暂时无法解析模型名称，原始标识已保留");
      await switchLocale("en");
      providerSpy.mockResolvedValue({ status: "ready", providers: [retiredProvider] });
      const retired = await renderPanel(baseMeta);
      facts(retired, "Model unlisted");
      expect(degradation(retired)).toBe("Model unlisted: not found in the current catalog, raw IDs preserved");
      await switchLocale("zh-Hans");
      facts(retired, "模型已下架");
      expect(degradation(retired)).toBe("模型已下架：当前模型目录中没有该模型，原始标识已保留");
      await switchLocale("en");
      providerSpy.mockRejectedValue(new Error("catalog unavailable"));
      const lookupFailed = await renderPanel(baseMeta);
      facts(lookupFailed, "Catalog lookup failed");
      expect(degradation(lookupFailed)).toBe("Failed to look up provider and model catalog; readable names are unavailable, raw IDs preserved");
      await switchLocale("zh-Hans");
      facts(lookupFailed, "目录查询失败");
      expect(degradation(lookupFailed)).toBe("供应商与模型目录查询失败，暂时无法解析可读名称，原始标识已保留");
      await switchLocale("en");
      providerSpy.mockResolvedValue({ status: "ready", providers: [provider] });
      const malformed = await renderPanel({ ...baseMeta, model_id: "", prompt: [], params_json: '{"duration":"5","broken":', inputs: [] });
      facts(malformed, "Model not recorded");
      expect(malformed.byTestID("viewer-params-error").textContent).toBe("Unable to parse parameter JSON. Expand Raw Info / JSON below to view or copy");
      expectText(malformed.byTestID("viewer-metadata-panel"), "No prompt recorded", "No direct inputs recorded");
      await switchLocale("zh-Hans");
      facts(malformed, "未记录模型");
      expect(malformed.byTestID("viewer-params-error").textContent).toBe("参数 JSON 无法解析，可展开原始信息查看和复制");
      expectText(malformed.byTestID("viewer-metadata-panel"), "未记录提示词", "未记录直接输入");
      await switchLocale("en");
      const emptyParams = await renderPanel({ ...baseMeta, prompt: [], params_json: "{}", inputs: [] });
      expectText(emptyParams.byTestID("viewer-metadata-panel"), "No parameters recorded");
      await switchLocale("zh-Hans");
      expectText(emptyParams.byTestID("viewer-metadata-panel"), "未记录参数");
    } finally {
      providerSpy.mockRestore();
    }
  });

  test("MetadataPanel apply and reload fallbacks update live across locales", async () => {
    setLocaleForTest("en");
    const metadataSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    let nextApply = async (): Promise<VersionApplyOutcome> => ({ status: "applied", message: "" });
    const reloadFeedback: ViewerVersionApplyFeedback = {
      activeReceipt: null, undoingReceipt: false, onUndoReceipt: async () => ({ ok: true, message: "" }),
      reloadingError: false, undoingError: false, onUndoError: async () => ({ ok: true, message: "" }),
      versionApplyError: {
        id: "err-reload-1", kind: "reload-failed", nodeID: "node", versionID: "v1", versionNumber: 1,
        message: "Config saved, but canvas reload failed: timeout",
        pendingReceipt: { kind: "apply-config-only", nodeID: "node", versionID: "v1", versionNumber: 1, undoCommandID: "cmd-1" },
      },
      onRetryReload: async () => ({ ok: true, message: "" }),
    };
    try {
      const view = await render(imageViewerElement({ metadataOpen: true }, { onApplyVersionConfig: () => nextApply(), versionApplyFeedback: reloadFeedback }));
      await flushMicrotasks(3);
      expectText(view.byTestID("viewer-metadata-panel"), "Apply Config");
      await click(view.byTestID("viewer-apply-config"));
      await flushMicrotasks(2);
      expect(view.byTestID("viewer-apply-feedback").textContent).toBe("Config applied");
      await switchLocale("zh-Hans");
      expect(view.byTestID("viewer-apply-config").textContent).toBe("应用配置");
      expect(view.byTestID("viewer-apply-feedback").textContent).toBe("已应用配置");
      await switchLocale("en");
      nextApply = async () => ({ status: "write-failed", message: "" });
      await click(view.byTestID("viewer-apply-config"));
      await flushMicrotasks(2);
      expect(view.byTestID("viewer-apply-feedback").textContent).toBe("Failed to apply config");
      await switchLocale("zh-Hans");
      expect(view.byTestID("viewer-apply-feedback").textContent).toBe("应用配置失败");
      await switchLocale("en");
      await click(view.byTestID("viewer-retry-reload"));
      await flushMicrotasks(2);
      expect(view.byTestID("viewer-apply-feedback").textContent).toBe("Canvas reloaded");
      await switchLocale("zh-Hans");
      expect(view.byTestID("viewer-apply-feedback").textContent).toBe("已重新读取画布");
    } finally {
      metadataSpy.mockRestore();
    }
  });

  test("MetadataPanel inline receipt undo action label updates live across locales", async () => {
    setLocaleForTest("en");
    const metadataSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    const feedback: ViewerVersionApplyFeedback = {
      activeReceipt: {
        id: "r-switch",
        kind: "switch-version-with-config",
        nodeID: "node",
        versionID: "v1",
        versionNumber: 1,
        undoCommandID: "cmd-switch",
      },
      undoingReceipt: false,
      onUndoReceipt: async () => ({ ok: true, message: "" }),
      versionApplyError: null,
      reloadingError: false,
      undoingError: false,
      onRetryReload: async () => ({ ok: true, message: "" }),
      onUndoError: async () => ({ ok: true, message: "" }),
    };
    try {
      const view = await render(
        imageViewerElement(
          { metadataOpen: true },
          { versionApplyFeedback: feedback, onApplyVersionConfig: async () => ({ status: "applied", message: "" }) },
        ),
      );
      await flushMicrotasks(3);
      expectAttr(view.byTestID("viewer-apply-undo"), "aria-label", "Undo version switch and config application");
      expectAttr(view.byTestID("viewer-apply-undo"), "title", "Undo version switch and config application");
      await switchLocale("zh-Hans");
      expectAttr(view.byTestID("viewer-apply-undo"), "aria-label", "撤销版本切换与配置应用");
      expectAttr(view.byTestID("viewer-apply-undo"), "title", "撤销版本切换与配置应用");
      await switchLocale("en");
      expectAttr(view.byTestID("viewer-apply-undo"), "aria-label", "Undo version switch and config application");
    } finally {
      metadataSpy.mockRestore();
    }
  });

  test("metadata load failures localize fallback and hide raw unknown errors across locales", async () => {
    setLocaleForTest("en");
    const metadataSpy = spyOn(Assets, "getAssetMetadata").mockRejectedValue(new Error("database exploded raw detail"));
    try {
      const view = await render(imageViewerElement({ metadataOpen: true }));
      await flushMicrotasks(3);
      const panelText = () => view.byTestID("viewer-metadata-panel").textContent ?? "";
      expectText(view.byTestID("viewer-metadata-panel"), "Failed to load asset metadata");
      expect(panelText()).not.toContain("database exploded raw detail");
      await switchLocale("zh-Hans");
      expectText(view.byTestID("viewer-metadata-panel"), "生成信息读取失败");
      expect(panelText()).not.toContain("database exploded raw detail");
    } finally {
      metadataSpy.mockRestore();
    }
  });

  test("zh-Hans metadata panel ignores prototype keys like __proto__ and constructor", async () => {
    setLocaleForTest("zh-Hans");
    const metadataSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue({
      ...baseMeta,
      params_json: '{"__proto__":"safe","constructor":"ctor","prompt_optimizer":true}',
    });
    try {
      const view = await render(imageViewerElement({ metadataOpen: true }));
      await flushMicrotasks(3);
      const text = view.byTestID("viewer-metadata-panel").textContent ?? "";
      expect(text).toContain("提示词优化");
      expect(text).toContain("constructor");
      expect(text).toContain("ctor");
    } finally {
      metadataSpy.mockRestore();
    }
  });
});
