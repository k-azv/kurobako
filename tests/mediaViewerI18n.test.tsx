import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { act, useRef, useState } from "react";
import type {
  VersionApplyOutcome,
  ViewerVersionApplyFeedback,
} from "@/components/shared/workspaceContracts";
import {
  MediaViewer,
  MediaViewerStageMenu,
  type ViewerStageMenuState,
} from "@/features/media/MediaViewer";
import { MetadataPanel } from "@/features/media/mediaViewerMetadata";
import * as mediaOrigin from "@/lib/mediaOrigin";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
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

afterEach(async () => {
  await act(async () => {
    resetLocaleForTest();
  });
});

async function switchLocale(localeTag: string): Promise<void> {
  await act(async () => {
    setLocaleForTest(localeTag);
  });
}

const baseMeta: AssetMetadata = {
  asset_id: "asset-v1",
  project_id: "project",
  provider_id: "provider-1",
  model_id: "model-1",
  input_mode: "reference",
  prompt: [],
  params_json: "{}",
  created_at: 0,
  inputs: [],
};

function makeVideoPreview(name = "") {
  return makeMediaPreview({
    name,
    mime_type: "video/mp4",
    media_url: "/versions/video.mp4",
    size_bytes: 1024 * 1024 * 1.5,
    width: 1920,
    height: 1080,
    fps: 23.976,
    duration_ms: 65000,
  });
}

function makeVersionMedia(versionNumber: number): NodeVersion {
  return makeVersion({
    id: `v${versionNumber}`,
    version_number: versionNumber,
    created_at: versionNumber,
    media: {
      ...makeVideoPreview(),
      media_url: `/versions/v${versionNumber}.mp4`,
    },
  });
}

const switchFlow = {
  onRequestSwitchVersion: async () => ({ apply: null }),
  onPreviewVersionConfig: async () => ({
    basis: { revision: 0, wires: [] },
    preview: null,
    versionNumber: 1,
  }),
  onRetryVersionConfig: async () => ({ status: "applied" as const, message: "" }),
  onRetryVersionCanvasReload: async () => ({ status: "applied" as const, message: "" }),
};

function viewerElement(
  overrides: Partial<Parameters<typeof MediaViewer>[0]["value"]> = {},
  props: Partial<Omit<Parameters<typeof MediaViewer>[0], "value">> = {},
) {
  return (
    <MediaViewer
      value={{
        nodeID: "node",
        source: "project-asset",
        assetID: "asset-v1",
        kind: "video",
        media: makeVideoPreview(),
        versionID: "v1",
        selectedVersionID: "v2",
        versions: [makeVersionMedia(1), makeVersionMedia(2)],
        ...overrides,
      }}
      close={() => {}}
      exportMedia={() => {}}
      exportState={{ status: "idle" }}
      versionSwitchFlow={switchFlow}
      {...props}
    />
  );
}

describe("media viewer and metadata bilingual rendering", () => {
  test("MediaViewer localizes chrome, version preview, specs, and switches live", async () => {
    setLocaleForTest("en");
    const metadataSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(baseMeta);
    try {
      const view = await render(viewerElement());
      await flushMicrotasks(3);
      expect(view.byTestID("media-viewer").getAttribute("aria-label")).toBe("Media viewer");
      expect(view.byRole("heading", "Media Asset")).not.toBeNull();
      expect(view.byTestID("media-viewer-stage").getAttribute("aria-label")).toBe(
        "Media viewer stage",
      );
      expect(view.byTestID("viewer-video-play").getAttribute("aria-label")).toBe("Play video");
      expect(
        view.byTestID("viewer-video-scrubber").querySelector('[role="slider"]')?.getAttribute(
          "aria-label",
        ),
      ).toBe("Video progress");
      expect(view.byTestID("viewer-specs").textContent).toBe(
        "1920×1080 · 23.98 fps · 1:05 · 1.5 MB",
      );
      expect(view.byTestID("viewer-footer").textContent).toContain("Media Asset");
      expect(view.byTestID("viewer-version-status").textContent).toBe("V1 / 2 versions");
      expect(view.byRole("group", "Version quick preview")).not.toBeNull();
      expect(view.byTestID("viewer-version-previous").getAttribute("aria-label")).toBe(
        "Previous version",
      );
      expect(view.byTestID("viewer-version-next").getAttribute("aria-label")).toBe(
        "Next version",
      );
      expect(view.byTestID("viewer-use-version").textContent).toBe("Select This Version");
      expect(view.byRole("button", "Save As").getAttribute("title")).toBe("Save As");
      expect(view.byRole("button", "Asset Metadata").getAttribute("title")).toBe(
        "Asset Metadata",
      );
      expect(view.byRole("button", "Close").getAttribute("title")).toBe("Close");

      await pressKey(view.byTestID("media-viewer-stage"), "ArrowRight");
      await flushMicrotasks();
      expect(view.byTestID("viewer-version-status").textContent).toContain("V2 / 2 versions");
      expect(view.byTestID("viewer-version-selected").textContent).toBe("Selected");
      expect(view.queryTestID("viewer-use-version")).toBeNull();

      await switchLocale("zh-Hans");
      expect(view.byTestID("media-viewer").getAttribute("aria-label")).toBe("媒体查看器");
      expect(view.byRole("heading", "媒体素材")).not.toBeNull();
      expect(view.byTestID("media-viewer-stage").getAttribute("aria-label")).toBe(
        "媒体查看器舞台",
      );
      expect(view.byTestID("viewer-video-play").getAttribute("aria-label")).toBe("播放视频");
      expect(
        view.byTestID("viewer-video-scrubber").querySelector('[role="slider"]')?.getAttribute(
          "aria-label",
        ),
      ).toBe("视频进度");
      expect(view.byTestID("viewer-specs").textContent).toBe(
        "1920×1080 · 23.98 fps · 1:05 · 1.5 MB",
      );
      expect(view.byTestID("viewer-footer").textContent).toContain("媒体素材");
      expect(view.byTestID("viewer-version-status").textContent).toContain("V2 / 共 2 版");
      expect(view.byTestID("viewer-version-selected").textContent).toBe("当前选用");
      expect(view.byRole("group", "生成版本浏览")).not.toBeNull();
      expect(view.byTestID("viewer-version-previous").getAttribute("aria-label")).toBe(
        "上一版",
      );
      expect(view.byTestID("viewer-version-next").getAttribute("aria-label")).toBe("下一版");
      expect(view.byRole("button", "另存为").getAttribute("title")).toBe("另存为");
      expect(view.byRole("button", "生成信息").getAttribute("title")).toBe("生成信息");
      expect(view.byRole("button", "关闭").getAttribute("title")).toBe("关闭");
      await view.unmount();

      await switchLocale("en");
      await cleanupDom();
      const singleView = await render(
        viewerElement({
          versions: [makeVersionMedia(1)],
          selectedVersionID: "v1",
        }),
      );
      await flushMicrotasks(3);
      expect(singleView.byTestID("viewer-version-status").textContent).toContain(
        "V1 / 1 version",
      );
      await switchLocale("zh-Hans");
      expect(singleView.byTestID("viewer-version-status").textContent).toContain(
        "V1 / 共 1 版",
      );
    } finally {
      metadataSpy.mockRestore();
    }
  });

  test("MediaViewerStageMenu localizes actions and updates while open", async () => {
    function Harness({
      exportBusy = false,
      initialMetadataOpen = false,
    }: {
      exportBusy?: boolean;
      initialMetadataOpen?: boolean;
    }) {
      const trigger = useRef<HTMLButtonElement>(null);
      const [menu, setMenu] = useState<ViewerStageMenuState | null>(null);
      const [metadataOpen, setMetadataOpen] = useState(initialMetadataOpen);
      const anchor = { kind: "point" as const, x: 20, y: 24 };
      return (
        <>
          <button
            ref={trigger}
            type="button"
            data-testid="stage-trigger"
            onClick={() => setMenu({ anchor, returnFocus: trigger.current })}
          >
            Stage
          </button>
          {menu ? (
            <MediaViewerStageMenu
              menu={menu}
              metadataAvailable
              metadataOpen={metadataOpen}
              exportBusy={exportBusy}
              onClose={() => setMenu(null)}
              onExport={() => {}}
              onToggleMetadata={() => setMetadataOpen((current) => !current)}
            />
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
    expect(menu.getAttribute("aria-label")).toBe("Media viewer menu");
    expect(view.byTestID("viewer-stage-export").textContent).toBe("Save As");
    expect(view.byTestID("viewer-stage-metadata").textContent).toBe("Show Asset Metadata");

    await switchLocale("zh-Hans");
    expect(menu.getAttribute("aria-label")).toBe("媒体查看器菜单");
    expect(view.byTestID("viewer-stage-export").textContent).toBe("另存为");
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
      .mockRejectedValueOnce(new Error("Network error"))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error(""))
      .mockResolvedValue(undefined);
    try {
      const audioMedia = makeMediaPreview({
        name: "Voice.mp3",
        mime_type: "audio/mpeg",
        media_url: "/versions/voice.mp3",
        size_bytes: 128,
        duration_ms: 4000,
      });
      const audioView = await render(
        viewerElement(
          { kind: "audio", media: audioMedia, versions: undefined, versionID: "v1" },
          { versionSwitchFlow: undefined },
        ),
      );
      await flushMicrotasks(3);
      expect(audioView.byTestID("viewer-waveform-error").textContent).toContain(
        "Failed to initialize waveform: Network error",
      );
      expect(audioView.byTestID("viewer-waveform-retry").textContent).toBe("Retry");
      expect(audioView.byTestID("viewer-audio-play").getAttribute("aria-label")).toBe(
        "Play audio",
      );
      expect(
        audioView.byTestID("viewer-audio-scrubber").querySelector('[role="slider"]')?.getAttribute(
          "aria-label",
        ),
      ).toBe("Audio progress");
      expect(audioView.queryTestID("viewer-audio-waveform")).toBeNull();

      await switchLocale("zh-Hans");
      expect(audioView.byTestID("viewer-waveform-error").textContent).toContain(
        "波形初始化失败：Network error",
      );
      expect(audioView.byTestID("viewer-waveform-retry").textContent).toBe("点击重试");
      expect(audioView.byTestID("viewer-audio-play").getAttribute("aria-label")).toBe(
        "播放音频",
      );
      expect(
        audioView.byTestID("viewer-audio-scrubber").querySelector('[role="slider"]')?.getAttribute(
          "aria-label",
        ),
      ).toBe("音频进度");
      await click(audioView.byTestID("viewer-waveform-retry"));
      await flushMicrotasks(3);
      expect(audioView.queryTestID("viewer-waveform-error")).toBeNull();
      expect(audioView.queryTestID("viewer-audio-waveform")).not.toBeNull();
      await audioView.unmount();

      await switchLocale("en");
      await cleanupDom();
      const noReasonView = await render(
        viewerElement(
          { kind: "audio", media: audioMedia, versions: undefined, versionID: "v1" },
          { versionSwitchFlow: undefined },
        ),
      );
      await flushMicrotasks(3);
      expect(noReasonView.byTestID("viewer-waveform-error").textContent).toContain(
        "Failed to initialize waveform",
      );
      await switchLocale("zh-Hans");
      expect(noReasonView.byTestID("viewer-waveform-error").textContent).toContain(
        "波形初始化失败",
      );
      await noReasonView.unmount();

      const imageMedia = makeMediaPreview({
        name: "",
        mime_type: "image/png",
        media_url: "/versions/image.png",
        size_bytes: 256,
        width: 640,
        height: 360,
      });
      await switchLocale("en");
      await cleanupDom();
      const imageView = await render(
        viewerElement(
          { kind: "image", media: imageMedia, versions: undefined, versionID: "v1" },
          { versionSwitchFlow: undefined },
        ),
      );
      await flushMicrotasks(3);
      const image = imageView.byTestID("media-viewer-stage").querySelector("img");
      expect(image?.getAttribute("alt")).toBe("Image asset");
      await act(async () => {
        image?.dispatchEvent(new Event("error"));
      });
      await flushMicrotasks();
      expect(imageView.byTestID("media-viewer-stage").querySelector('[role="alert"]')?.textContent).toBe(
        "Failed to load image",
      );
      await switchLocale("zh-Hans");
      expect(imageView.byTestID("media-viewer-stage").querySelector("img")?.getAttribute("alt")).toBe(
        "图片素材",
      );
      await imageView.unmount();

      await cleanupDom();
      const imageViewZh = await render(
        viewerElement(
          { kind: "image", media: imageMedia, versions: undefined, versionID: "v1" },
          { versionSwitchFlow: undefined },
        ),
      );
      await flushMicrotasks(3);
      const imageZh = imageViewZh.byTestID("media-viewer-stage").querySelector("img");
      await act(async () => {
        imageZh?.dispatchEvent(new Event("error"));
      });
      await flushMicrotasks();
      expect(
        imageViewZh.byTestID("media-viewer-stage").querySelector('[role="alert"]')?.textContent,
      ).toBe("图片加载失败");
    } finally {
      metadataSpy.mockRestore();
      originSpy.mockRestore();
    }
  });

  test("MetadataPanel localizes facts, parameters, prompt refs, raw info, and direct inputs live", async () => {
    setLocaleForTest("en");
    const provider = makeProvider({
      id: "provider-1",
      name: "MiniMax Main",
      track: "media",
      preset_id: "minimax",
      site_id: "cn",
      models: ["model-1"],
    });
    const option = (value: string, label = value) => ({ value, label });
    const parameter = (
      key: string,
      kind: string,
      ...options: ReturnType<typeof option>[]
    ) => ({
      key,
      kind,
      options,
      default: options[0]?.value ?? "",
      advanced: false,
      dynamic_options: false,
    });
    const model: ModelCapabilities = {
      id: "model-1",
      label: "Hailuo Video 2.3",
      provider_id: "provider-1",
      provider_name: "MiniMax Main",
      preset_id: "minimax",
      protocol: "",
      node_kind: "video",
      supports_cancel: true,
      modes: [
        makeInputMode({
          id: "reference",
          parameter_overrides: {
            aspect_ratio: {
              disabled: false,
              default: "adaptive",
              options: [option("adaptive", "自适应")],
            },
          },
        }),
      ],
      parameters: [
        parameter("duration", "select", option("5"), option("10")),
        parameter("aspect_ratio", "select", option("16:9"), option("9:16")),
        parameter("prompt_optimizer", "toggle", option("true"), option("false")),
      ],
      constraints: [],
    };
    const providerSpy = spyOn(Generation, "listProviders").mockResolvedValue([provider]);
    const modelSpy = spyOn(Generation, "listModels").mockResolvedValue([model]);
    const copied: string[] = [];
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
    const metadata: AssetMetadata = {
      ...baseMeta,
      prompt: [
        { type: "text", text: "Shot " },
        { type: "ref", slot_index: 0, fallback_label: "old" },
        { type: "text", text: " with " },
        { type: "ref", slot_index: -1, fallback_label: "" },
      ],
      params_json: JSON.stringify({
        duration: "5",
        aspect_ratio: "adaptive",
        prompt_optimizer: "true",
        custom_flag: "精确值",
      }),
      inputs: [
        {
          slot_index: 0,
          role: "reference",
          kind: "image",
          name: "Hero shot.png",
          input_asset_id: "img-1",
          input_blob_id: "blob-1",
          removed: false,
        },
        {
          slot_index: 1,
          role: "reference",
          kind: "image",
          name: "",
          input_asset_id: "img-2",
          input_blob_id: "blob-2",
          removed: true,
        },
        {
          slot_index: 2,
          role: "reference",
          kind: "text",
          name: "",
          input_asset_id: "txt-1",
          input_blob_id: "",
          removed: false,
        },
      ],
    };
    try {
      const view = await render(
        <MetadataPanel metadata={metadata} previews={{}} error="" kind="video" />,
      );
      await flushMicrotasks(3);
      const facts = () =>
        view.byTestID("viewer-metadata-facts").textContent ?? "";
      expect(view.byTestID("viewer-metadata-panel").getAttribute("aria-label")).toBe(
        "Asset Metadata",
      );
      expect(facts()).toContain("Model");
      expect(facts()).toContain("Provider");
      expect(facts()).toContain("Input Mode");
      expect(facts()).toContain("MiniMax Main");
      expect(facts()).toContain("Hailuo Video 2.3");
      expect(facts()).toContain("Reference Generation");
      expect(view.byTestID("viewer-metadata-panel").textContent).toContain("Prompt");
      expect(view.byTestID("viewer-metadata-panel").textContent).toContain("Parameters");
      expect(view.byTestID("viewer-metadata-panel").textContent).toContain("Direct Inputs");
      expect(view.byTestID("viewer-parameter-duration").textContent).toContain("5s");
      expect(view.byTestID("viewer-parameter-aspect_ratio").textContent).toContain("Adaptive");
      expect(view.byTestID("viewer-parameter-prompt_optimizer").textContent).toContain("On");
      expect(view.byTestID("viewer-parameter-custom_flag").textContent).toContain("精确值");
      expect(view.byTestID("viewer-metadata-panel").querySelector("caption")?.textContent).toBe(
        "Generation parameters",
      );
      expect(view.byTestID("viewer-prompt-ref-0").textContent).toBe("@Hero shot");
      const invalidRef = view.byTestID("viewer-prompt-ref-invalid");
      expect(invalidRef.textContent).toBe("@Invalid reference");
      expect(invalidRef.getAttribute("title")).toBe(
        "The input for this reference was removed or not recorded",
      );
      expect(view.byTestID("viewer-copy-prompt").getAttribute("aria-label")).toBe("Copy prompt");
      expect(view.byTestID("viewer-raw-info").textContent).toContain("Raw Info / JSON");
      expect(view.byTestID("viewer-raw-info").textContent).toContain("Provider ID");
      expect(view.byTestID("viewer-raw-info").textContent).toContain("Model ID");
      expect(view.byTestID("viewer-raw-info").textContent).toContain("Input Mode ID");
      expect(
        view.byTestID("viewer-raw-info").querySelector("pre")?.getAttribute("aria-label"),
      ).toBe("Raw parameter JSON");
      expect(view.byTestID("viewer-copy-raw-json").textContent).toBe("Copy Raw JSON");
      expect(view.byTestID("metadata-input-0").textContent).toContain(
        "Image · Reference · Slot 1",
      );
      expect(view.byTestID("metadata-input-removed-1").textContent).toContain("Unnamed input");
      expect(view.byTestID("metadata-input-removed-1").textContent).toContain(
        "Image · Reference · Slot 2",
      );
      expect(view.byTestID("metadata-input-removed-1").textContent).toContain(
        "Removed (unavailable)",
      );
      expect(view.byTestID("metadata-input-2").textContent).toContain(
        "Text · Reference · Slot 3",
      );
      await click(view.byTestID("viewer-copy-prompt"));
      await flushMicrotasks();
      expect(copied).toEqual(["Shot @Hero shot with @Invalid reference"]);
      expect(view.byTestID("viewer-copy-prompt").textContent).toBe("Copied");

      await switchLocale("zh-Hans");
      expect(view.byTestID("viewer-metadata-panel").getAttribute("aria-label")).toBe(
        "生成信息",
      );
      expect(facts()).toContain("模型");
      expect(facts()).toContain("服务商");
      expect(facts()).toContain("输入模式");
      expect(facts()).toContain("参考生成");
      expect(view.byTestID("viewer-metadata-panel").textContent).toContain("提示词");
      expect(view.byTestID("viewer-metadata-panel").textContent).toContain("参数");
      expect(view.byTestID("viewer-metadata-panel").textContent).toContain("直接输入");
      expect(view.byTestID("viewer-parameter-duration").textContent).toContain("5 秒");
      expect(view.byTestID("viewer-parameter-aspect_ratio").textContent).toContain("自适应");
      expect(view.byTestID("viewer-parameter-prompt_optimizer").textContent).toContain("开启");
      expect(view.byTestID("viewer-metadata-panel").querySelector("caption")?.textContent).toBe(
        "生成参数",
      );
      expect(view.byTestID("viewer-prompt-ref-invalid").textContent).toBe("@已失效参考");
      expect(view.byTestID("viewer-prompt-ref-invalid").getAttribute("title")).toBe(
        "该引用对应的输入已移除或未随记录保留",
      );
      expect(view.byTestID("viewer-copy-prompt").getAttribute("aria-label")).toBe("复制提示词");
      expect(view.byTestID("viewer-copy-prompt").textContent).toBe("已复制");
      expect(view.byTestID("viewer-raw-info").textContent).toContain("原始信息 / JSON");
      expect(view.byTestID("viewer-raw-info").textContent).toContain("服务商 ID");
      expect(view.byTestID("viewer-raw-info").textContent).toContain("模型 ID");
      expect(view.byTestID("viewer-raw-info").textContent).toContain("输入模式 ID");
      expect(
        view.byTestID("viewer-raw-info").querySelector("pre")?.getAttribute("aria-label"),
      ).toBe("原始参数 JSON");
      expect(view.byTestID("viewer-copy-raw-json").textContent).toBe("复制原始 JSON");
      expect(view.byTestID("metadata-input-0").textContent).toContain("图片 · 参考 · 槽位 1");
      expect(view.byTestID("metadata-input-removed-1").textContent).toContain("未命名输入");
      expect(view.byTestID("metadata-input-removed-1").textContent).toContain(
        "图片 · 参考 · 槽位 2",
      );
      expect(view.byTestID("metadata-input-removed-1").textContent).toContain(
        "已移除（不可用）",
      );
      expect(view.byTestID("metadata-input-2").textContent).toContain(
        "文本 · 参考 · 槽位 3",
      );
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
      providerSpy.mockRestore();
      modelSpy.mockRestore();
    }
  });

  test("MetadataPanel localizes degraded catalog states, parse errors, and empty states", async () => {
    setLocaleForTest("en");
    const provider = makeProvider({
      id: "provider-1",
      name: "MiniMax Main",
      track: "media",
      preset_id: "minimax",
      site_id: "cn",
      models: ["model-1"],
    });
    const providerSpy = spyOn(Generation, "listProviders").mockResolvedValue([]);
    const modelSpy = spyOn(Generation, "listModels").mockResolvedValue([]);
    const renderPanel = async (metadata: AssetMetadata) => {
      await cleanupDom();
      const view = await render(
        <MetadataPanel metadata={metadata} previews={{}} error="" kind="video" />,
      );
      await flushMicrotasks(3);
      return view;
    };
    const facts = (view: RenderedView) =>
      view.byTestID("viewer-metadata-facts").textContent ?? "";
    try {
      const unrecorded = await renderPanel({
        ...baseMeta,
        provider_id: "",
        input_mode: "",
      });
      expect(facts(unrecorded)).toContain("Provider not recorded");
      expect(facts(unrecorded)).toContain("Model name unavailable");
      expect(facts(unrecorded)).toContain("Input mode not recorded");
      await switchLocale("zh-Hans");
      expect(facts(unrecorded)).toContain("未记录服务商");
      expect(facts(unrecorded)).toContain("无法解析模型名称");
      expect(facts(unrecorded)).toContain("未记录输入模式");
      await unrecorded.unmount();

      await switchLocale("en");
      providerSpy.mockResolvedValue([]);
      modelSpy.mockResolvedValue([]);
      const deleted = await renderPanel(baseMeta);
      expect(facts(deleted)).toContain("Deleted provider");
      expect(facts(deleted)).toContain("Model unavailable");
      expect(deleted.byTestID("viewer-metadata-degradation").textContent).toBe(
        "Provider deleted: model name unavailable, raw IDs preserved",
      );
      await switchLocale("zh-Hans");
      expect(facts(deleted)).toContain("已删除服务商");
      expect(facts(deleted)).toContain("模型随之不可用");
      expect(deleted.byTestID("viewer-metadata-degradation").textContent).toBe(
        "已删除服务商：暂时无法解析模型名称，原始标识已保留",
      );
      await deleted.unmount();

      await switchLocale("en");
      providerSpy.mockResolvedValue([provider]);
      modelSpy.mockResolvedValue([]);
      const retired = await renderPanel(baseMeta);
      expect(facts(retired)).toContain("Model unlisted");
      expect(retired.byTestID("viewer-metadata-degradation").textContent).toBe(
        "Model unlisted: not found in the current catalog, raw IDs preserved",
      );
      await switchLocale("zh-Hans");
      expect(facts(retired)).toContain("模型已下架");
      expect(retired.byTestID("viewer-metadata-degradation").textContent).toBe(
        "模型已下架：当前模型目录中没有该模型，原始标识已保留",
      );
      await retired.unmount();

      await switchLocale("en");
      providerSpy.mockRejectedValue(new Error("catalog unavailable"));
      modelSpy.mockRejectedValue(new Error("catalog unavailable"));
      const lookupFailed = await renderPanel(baseMeta);
      expect(facts(lookupFailed)).toContain("Catalog lookup failed");
      expect(lookupFailed.byTestID("viewer-metadata-degradation").textContent).toBe(
        "Failed to look up provider and model catalog; readable names are unavailable, raw IDs preserved",
      );
      await switchLocale("zh-Hans");
      expect(facts(lookupFailed)).toContain("目录查询失败");
      expect(lookupFailed.byTestID("viewer-metadata-degradation").textContent).toBe(
        "服务商与模型目录查询失败，暂时无法解析可读名称，原始标识已保留",
      );
      await lookupFailed.unmount();

      await switchLocale("en");
      providerSpy.mockResolvedValue([provider]);
      modelSpy.mockResolvedValue([]);
      const malformed = await renderPanel({
        ...baseMeta,
        model_id: "",
        prompt: [],
        params_json: '{"duration":"5","broken":',
        inputs: [],
      });
      expect(facts(malformed)).toContain("Model not recorded");
      expect(malformed.byTestID("viewer-params-error").textContent).toBe(
        "Unable to parse parameter JSON. Expand Raw Info / JSON below to view or copy",
      );
      expect(malformed.byTestID("viewer-metadata-panel").textContent).toContain(
        "No prompt recorded",
      );
      expect(malformed.byTestID("viewer-metadata-panel").textContent).toContain(
        "No direct inputs recorded",
      );
      await switchLocale("zh-Hans");
      expect(facts(malformed)).toContain("未记录模型");
      expect(malformed.byTestID("viewer-params-error").textContent).toBe(
        "参数 JSON 无法解析，可展开原始信息查看和复制",
      );
      expect(malformed.byTestID("viewer-metadata-panel").textContent).toContain("未记录提示词");
      expect(malformed.byTestID("viewer-metadata-panel").textContent).toContain(
        "未记录直接输入",
      );
      await malformed.unmount();

      await switchLocale("en");
      const emptyParams = await renderPanel({
        ...baseMeta,
        prompt: [],
        params_json: "{}",
        inputs: [],
      });
      expect(emptyParams.byTestID("viewer-metadata-panel").textContent).toContain(
        "No parameters recorded",
      );
      await switchLocale("zh-Hans");
      expect(emptyParams.byTestID("viewer-metadata-panel").textContent).toContain(
        "未记录参数",
      );
    } finally {
      providerSpy.mockRestore();
      modelSpy.mockRestore();
    }
  });

  test("MetadataPanel apply and reload fallbacks update live across locales", async () => {
    setLocaleForTest("en");
    const metadataSpy = spyOn(Assets, "getAssetMetadata").mockResolvedValue(null);
    let nextApply = async (): Promise<VersionApplyOutcome> => ({
      status: "applied",
      message: "",
    });
    const reloadFeedback: ViewerVersionApplyFeedback = {
      activeReceipt: null,
      undoingReceipt: false,
      onUndoReceipt: async () => ({ ok: true, message: "" }),
      reloadingError: false,
      undoingError: false,
      onUndoError: async () => ({ ok: true, message: "" }),
      versionApplyError: {
        id: "err-reload-1",
        kind: "reload-failed",
        nodeID: "node",
        versionID: "v1",
        versionNumber: 1,
        message: "Config saved, but canvas reload failed: timeout",
        pendingReceipt: {
          nodeID: "node",
          versionID: "v1",
          label: "Applied",
          undoScope: "config",
          undoCommandID: "cmd-1",
        },
      },
      onRetryReload: async () => ({ ok: true, message: "" }),
    };
    try {
      const view = await render(
        viewerElement(
          {
            metadataOpen: true,
            kind: "image",
            media: makeMediaPreview({ name: "Shot.png", media_url: "/versions/shot.png" }),
            versions: undefined,
            versionID: "v1",
            selectedVersionID: "v1",
          },
          {
            versionSwitchFlow: undefined,
            onApplyVersionConfig: () => nextApply(),
            versionApplyFeedback: reloadFeedback,
          },
        ),
      );
      await flushMicrotasks(3);
      expect(view.byTestID("viewer-metadata-panel").textContent).toContain("Apply Config");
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
      expect(view.byTestID("viewer-apply-feedback").textContent).toBe(
        "Failed to apply config",
      );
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

  test("metadata load failures localize fallback and hide raw unknown errors across locales", async () => {
    setLocaleForTest("en");
    const metadataSpy = spyOn(Assets, "getAssetMetadata").mockRejectedValue(
      new Error("database exploded raw detail"),
    );
    try {
      const view = await render(
        viewerElement(
          {
            metadataOpen: true,
            kind: "image",
            media: makeMediaPreview({ name: "Shot.png", media_url: "/versions/shot.png" }),
            versions: undefined,
            versionID: "v1",
            selectedVersionID: "v1",
          },
          { versionSwitchFlow: undefined },
        ),
      );
      await flushMicrotasks(3);
      const panelText = () => view.byTestID("viewer-metadata-panel").textContent ?? "";
      expect(panelText()).toContain("Failed to load asset metadata");
      expect(panelText()).not.toContain("database exploded raw detail");
      await switchLocale("zh-Hans");
      expect(panelText()).toContain("生成信息读取失败");
      expect(panelText()).not.toContain("database exploded raw detail");
    } finally {
      metadataSpy.mockRestore();
    }
  });
});
