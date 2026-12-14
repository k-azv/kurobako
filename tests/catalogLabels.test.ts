import { afterEach, describe, expect, test } from "bun:test";
import {
  catalogModeLabel,
  constraintMessage,
  libraryInputModeLabel,
  mediaKindLabel,
  parameterGroupLabel,
  parameterLabel,
  parameterOptionLabel,
  providerDiscoveryMessage,
  providerPingMessage,
  roleLabel,
  siteLabel,
  validationKindLabel,
} from "@/lib/catalogLabels";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";

afterEach(() => {
  resetLocaleForTest();
});

describe("catalogLabels bilingual rendering", () => {
  test("renders preset sites, input modes, roles, and media kinds in en and zh-Hans", () => {
    setLocaleForTest("en");
    expect(siteLabel("cn")).toBe("Mainland China");
    expect(siteLabel("intl")).toBe("International");
    expect(siteLabel("custom")).toBe("custom");
    expect(catalogModeLabel("text-to-image")).toBe("Text to Image");
    expect(catalogModeLabel("reference")).toBe("Reference to Image");
    expect(catalogModeLabel("text-to-video")).toBe("Text to Video");
    expect(catalogModeLabel("first-frame")).toBe("First Frame");
    expect(catalogModeLabel("first-last-frame")).toBe("First & Last Frame");
    expect(catalogModeLabel("omni-reference")).toBe("Omni Reference");
    expect(catalogModeLabel("tts")).toBe("Text to Speech");
    expect(catalogModeLabel("music")).toBe("Music Generation");
    expect(catalogModeLabel("script")).toBe("Text Generation");
    expect(catalogModeLabel("")).toBe("Default Mode");
    expect(catalogModeLabel("custom")).toBe("custom");
    expect(libraryInputModeLabel("image-reference")).toBe("Image Reference");
    expect(libraryInputModeLabel("reference")).toBe("Reference Generation");
    expect(libraryInputModeLabel("text-to-speech")).toBe("Text to Speech");
    expect(libraryInputModeLabel("text")).toBe("Text Generation");
    expect(libraryInputModeLabel("script")).toBe("script");
    expect(libraryInputModeLabel("")).toBe("Default Mode");
    expect(roleLabel("first_frame")).toBe("First Frame");
    expect(roleLabel("last_frame")).toBe("Last Frame");
    expect(roleLabel("reference")).toBe("Reference");
    expect(roleLabel("custom")).toBe("Current Role");
    expect(mediaKindLabel("image")).toBe("Image");
    expect(mediaKindLabel("video")).toBe("Video");
    expect(mediaKindLabel("audio")).toBe("Audio");
    expect(mediaKindLabel("text")).toBe("Text");
    expect(mediaKindLabel("other")).toBe("Media");
    expect(validationKindLabel("image")).toBe("Image");
    expect(validationKindLabel("unknown")).toBe("Unknown media");

    setLocaleForTest("zh-Hans");
    expect(siteLabel("cn")).toBe("中国大陆");
    expect(siteLabel("intl")).toBe("国际站");
    expect(catalogModeLabel("reference")).toBe("参考生图");
    expect(catalogModeLabel("tts")).toBe("语音合成");
    expect(catalogModeLabel("script")).toBe("文本生成");
    expect(catalogModeLabel("")).toBe("默认模式");
    expect(libraryInputModeLabel("image-reference")).toBe("图片参考");
    expect(libraryInputModeLabel("reference")).toBe("参考生成");
    expect(libraryInputModeLabel("text-to-speech")).toBe("语音合成");
    expect(libraryInputModeLabel("text")).toBe("文本生成");
    expect(libraryInputModeLabel("script")).toBe("script");
    expect(roleLabel("first_frame")).toBe("首帧");
    expect(roleLabel("last_frame")).toBe("尾帧");
    expect(roleLabel("reference")).toBe("参考");
    expect(roleLabel("custom")).toBe("当前用途");
    expect(mediaKindLabel("image")).toBe("图片");
    expect(mediaKindLabel("text")).toBe("文本");
    expect(mediaKindLabel("other")).toBe("媒体");
    expect(validationKindLabel("unknown")).toBe("该类型素材");
  });

  test("renders parameter labels, groups, options, voices, and constraints in en and zh-Hans", () => {
    setLocaleForTest("en");
    expect(parameterLabel("duration")).toBe("Duration");
    expect(parameterLabel("aspect_ratio")).toBe("Aspect Ratio");
    expect(parameterLabel("voice_id")).toBe("Voice");
    expect(parameterLabel("unknown_key")).toBe("unknown_key");
    expect(parameterGroupLabel("common")).toBe("Common");
    expect(parameterGroupLabel("")).toBe("Common");
    expect(parameterGroupLabel("expression")).toBe("Expression");
    expect(parameterGroupLabel("generate_optimization")).toBe("Optimization");
    expect(parameterGroupLabel("output_spec")).toBe("Output Specs");
    expect(parameterGroupLabel("generation")).toBe("Generation");
    expect(parameterGroupLabel("custom.group")).toBe("custom.group");

    const toggle = { key: "prompt_optimizer", kind: "toggle" };
    expect(parameterOptionLabel(toggle, { value: "true" })).toBe("On");
    expect(parameterOptionLabel(toggle, { value: "false" })).toBe("Off");
    expect(
      parameterOptionLabel({ key: "aspect_ratio", kind: "select" }, { value: "adaptive" }),
    ).toBe("Adaptive");
    expect(parameterOptionLabel({ key: "aspect_ratio", kind: "select" }, { value: "auto" })).toBe(
      "Auto",
    );
    expect(parameterOptionLabel({ key: "emotion", kind: "select" }, { value: "auto" })).toBe(
      "Auto",
    );
    expect(parameterOptionLabel({ key: "duration", kind: "select" }, { value: "10" })).toBe("10s");
    expect(parameterOptionLabel({ key: "resolution", kind: "select" }, { value: "1080P" })).toBe(
      "1080P",
    );
    expect(
      parameterOptionLabel(
        { key: "voice_id", kind: "dynamic_option" },
        { value: "male-qn-qingse" },
      ),
    ).toBe("Youthful Male");
    expect(
      parameterOptionLabel(
        { key: "voice_id", kind: "dynamic_option" },
        { value: "remote-voice", label: "Custom Voice" },
      ),
    ).toBe("Custom Voice");
    expect(
      parameterOptionLabel({ key: "voice_id", kind: "dynamic_option" }, { value: "remote-voice" }),
    ).toBe("remote-voice");
    expect(constraintMessage("duration_2k")).toBe("Duration at 2K is limited to 5, 8, or 10s");
    expect(constraintMessage("duration_1080p")).toBe("Duration at 1080P is limited to 6s");
    expect(constraintMessage("fast_pretreatment_requires_optimizer")).toBe(
      "Fast Pretreatment only applies when Prompt Optimizer is on",
    );
    expect(constraintMessage("unknown")).toBe(
      "Parameter combination is not supported by this model",
    );

    setLocaleForTest("zh-Hans");
    expect(parameterLabel("duration")).toBe("时长");
    expect(parameterLabel("aspect_ratio")).toBe("宽高比");
    expect(parameterLabel("voice_id")).toBe("音色");
    expect(parameterGroupLabel("common")).toBe("常用参数");
    expect(parameterGroupLabel("expression")).toBe("表达与优化");
    expect(parameterGroupLabel("generate_optimization")).toBe("生成优化");
    expect(parameterGroupLabel("output_spec")).toBe("输出规格");
    expect(parameterGroupLabel("generation")).toBe("生成参数");
    expect(parameterOptionLabel(toggle, { value: "true" })).toBe("开启");
    expect(parameterOptionLabel(toggle, { value: "false" })).toBe("关闭");
    expect(
      parameterOptionLabel({ key: "aspect_ratio", kind: "select" }, { value: "adaptive" }),
    ).toBe("自适应");
    expect(parameterOptionLabel({ key: "aspect_ratio", kind: "select" }, { value: "auto" })).toBe(
      "自动",
    );
    expect(parameterOptionLabel({ key: "duration", kind: "select" }, { value: "10" })).toBe(
      "10 秒",
    );
    expect(
      parameterOptionLabel({ key: "voice_id", kind: "dynamic_option" }, { value: "female-yujie" }),
    ).toBe("御姐音色");
    expect(constraintMessage("duration_2k")).toBe("2K 分辨率下时长仅支持 5、8、10 秒");
    expect(constraintMessage("duration_1080p")).toBe("1080P 分辨率下时长仅支持 6 秒");
    expect(constraintMessage("fast_pretreatment_requires_optimizer")).toBe(
      "快速预处理仅在提示词优化开启时生效",
    );
    expect(constraintMessage("unknown")).toBe("参数组合不受当前模型支持");
  });

  test("renders provider ping and model discovery feedback from structured status", () => {
    setLocaleForTest("en");
    expect(providerPingMessage({ ok: true, discovery_supported: true }, "text")).toBe(
      "Connection test succeeded",
    );
    expect(providerPingMessage({ ok: true, discovery_supported: false }, "media")).toBe(
      "Connection test succeeded",
    );
    expect(providerPingMessage({ ok: true, discovery_supported: false }, "text")).toBe(
      "Service reachable, but this endpoint does not support model discovery; enter model IDs manually",
    );
    expect(providerPingMessage({ ok: false, discovery_supported: false }, "text")).toBe(
      "Connection failed",
    );
    expect(providerDiscoveryMessage({ supported: true, discovered_models: ["a"] })).toBe(
      "Fetched 1 model",
    );
    expect(providerDiscoveryMessage({ supported: true, discovered_models: ["a", "b"] })).toBe(
      "Fetched 2 models",
    );
    expect(
      providerDiscoveryMessage({
        supported: false,
        reason_code: "media_preset_unsupported",
        discovered_models: [],
      }),
    ).toBe("Official media presets use fixed models and do not support discovery");
    expect(
      providerDiscoveryMessage({
        supported: false,
        reason_code: "endpoint_unsupported",
        discovered_models: [],
      }),
    ).toBe("This protocol endpoint does not support listing models; enter model IDs manually");
    expect(
      providerDiscoveryMessage({
        supported: false,
        reason_code: "empty_list",
        discovered_models: [],
      }),
    ).toBe("No models returned by this protocol; enter model IDs manually");

    setLocaleForTest("zh-Hans");
    expect(providerPingMessage({ ok: true, discovery_supported: false }, "media")).toBe(
      "连通性测试成功",
    );
    expect(providerPingMessage({ ok: true, discovery_supported: false }, "text")).toBe(
      "服务可达，但该协议端点不支持模型列表发现，请手动填写模型标识",
    );
    expect(providerPingMessage({ ok: false, discovery_supported: true }, "media")).toBe("连接失败");
    expect(providerDiscoveryMessage({ supported: true, discovered_models: ["a", "b"] })).toBe(
      "已拉取 2 个模型",
    );
    expect(
      providerDiscoveryMessage({
        supported: false,
        reason_code: "media_preset_unsupported",
        discovered_models: [],
      }),
    ).toBe("媒体官方预设不支持模型发现，使用固定官方模型");
    expect(
      providerDiscoveryMessage({
        supported: false,
        reason_code: "endpoint_unsupported",
        discovered_models: [],
      }),
    ).toBe("该协议端点不支持模型列表，可直接手动填写模型标识");
    expect(
      providerDiscoveryMessage({
        supported: false,
        reason_code: "empty_list",
        discovered_models: [],
      }),
    ).toBe("该协议未返回模型列表，可直接手动填写模型标识");
  });
});
