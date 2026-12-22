import { afterEach, describe, expect, test } from "bun:test";
import {
  catalogModeLabel,
  constraintMessage,
  isStandardParameterKey,
  libraryInputModeLabel,
  lockSourceLabel,
  mediaKindLabel,
  parameterGroupLabel,
  parameterLabel,
  parameterOptionLabel,
  reasoningEffortLabel,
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
    expect(siteLabel("cn")).toBe("China");
    expect(siteLabel("intl")).toBe("Global");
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
    expect(siteLabel("cn")).toBe("国内站");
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

  test("renders standard parameter labels, fallback labels, options, locks, and constraints in en and zh-Hans", () => {
    setLocaleForTest("en");
    expect(parameterLabel("duration")).toBe("Duration");
    expect(parameterLabel("aspect_ratio")).toBe("Aspect Ratio");
    expect(parameterLabel("voice_id")).toBe("Voice");
    expect(parameterLabel("audio_format")).toBe("Audio format");
    expect(parameterLabel("volume")).toBe("Volume");
    expect(parameterLabel("pitch")).toBe("Pitch");
    expect(parameterLabel("reasoning_effort")).toBe("Reasoning");
    expect(parameterLabel("prompt_expansion_mode", "Prompt Expansion")).toBe("Prompt Expansion");
    expect(parameterLabel("prompt_expansion_mode", "Prompt Expansion", "Prompt Enhance")).toBe(
      "Prompt Enhance",
    );
    expect(parameterLabel("duration", "Duration", "Custom Duration")).toBe("Custom Duration");
    expect(parameterLabel("unknown_key")).toBe("unknown_key");
    expect(isStandardParameterKey("reasoning_effort")).toBe(true);
    expect(isStandardParameterKey("prompt_expansion_mode")).toBe(false);
    expect(parameterGroupLabel("common")).toBe("Common");
    expect(parameterGroupLabel("")).toBe("Common");
    expect(parameterGroupLabel("expression")).toBe("Expression");
    expect(parameterGroupLabel("generate_optimization")).toBe("Optimization");
    expect(parameterGroupLabel("output_spec")).toBe("Output Specs");
    expect(parameterGroupLabel("generation")).toBe("Generation");
    expect(parameterGroupLabel("custom.group")).toBe("custom.group");

    const toggle = { key: "disable_prompt_enhanced", kind: "toggle" };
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
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "off" }),
    ).toBe("Off");
    expect(
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "minimal" }),
    ).toBe("Minimal");
    expect(
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "low" }),
    ).toBe("Low");
    expect(
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "medium" }),
    ).toBe("Medium");
    expect(
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "high" }),
    ).toBe("High");
    expect(
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "xhigh" }),
    ).toBe("XHigh");
    expect(
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "max" }),
    ).toBe("Max");
    expect(reasoningEffortLabel("xhigh")).toBe("XHigh");
    expect(
      parameterOptionLabel(
        { key: "voice_id", kind: "searchable_select" },
        { value: "male-qn-qingse", fallback_label: "Youth Male" },
      ),
    ).toBe("Youth Male");
    expect(
      parameterOptionLabel(
        { key: "voice_id", kind: "searchable_select" },
        { value: "remote-voice", label: "Custom Voice", fallback_label: "Fallback" },
      ),
    ).toBe("Custom Voice");
    expect(
      parameterOptionLabel(
        { key: "voice_id", kind: "searchable_select" },
        { value: "remote-voice" },
      ),
    ).toBe("remote-voice");
    expect(lockSourceLabel("follow_first_frame", "Follow first frame")).toBe("Follow first frame");
    expect(lockSourceLabel("follow_first_last_frame", "Follow first last frame")).toBe(
      "Follow first & last frame",
    );
    expect(lockSourceLabel("custom_lock", "Custom Source")).toBe("Custom Source");
    expect(constraintMessage("duration_2k")).toBe("Duration at 2K is limited to 5, 8, or 10s");
    expect(constraintMessage("duration_1080p")).toBe("Duration at 1080P is limited to 6s");
    expect(constraintMessage("unknown")).toBe(
      "Parameter combination is not supported by this model",
    );

    setLocaleForTest("zh-Hans");
    expect(parameterLabel("duration")).toBe("时长");
    expect(parameterLabel("aspect_ratio")).toBe("宽高比");
    expect(parameterLabel("voice_id")).toBe("音色");
    expect(parameterLabel("audio_format")).toBe("音频格式");
    expect(parameterLabel("volume")).toBe("音量");
    expect(parameterLabel("pitch")).toBe("音调");
    expect(parameterLabel("reasoning_effort")).toBe("推理强度");
    expect(parameterLabel("prompt_expansion_mode", "Prompt Expansion")).toBe("Prompt Expansion");
    expect(parameterLabel("prompt_expansion_mode", "Prompt Expansion", "提示词扩展")).toBe(
      "提示词扩展",
    );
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
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "off" }),
    ).toBe("Off");
    expect(
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "minimal" }),
    ).toBe("Minimal");
    expect(
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "low" }),
    ).toBe("Low");
    expect(
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "medium" }),
    ).toBe("Medium");
    expect(
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "high" }),
    ).toBe("High");
    expect(
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "xhigh" }),
    ).toBe("XHigh");
    expect(
      parameterOptionLabel({ key: "reasoning_effort", kind: "select" }, { value: "max" }),
    ).toBe("Max");
    expect(reasoningEffortLabel("xhigh")).toBe("XHigh");
    expect(
      parameterOptionLabel(
        { key: "voice_id", kind: "searchable_select" },
        { value: "female-yujie", fallback_label: "Mature Female" },
      ),
    ).toBe("Mature Female");
    expect(lockSourceLabel("follow_first_frame", "Follow first frame")).toBe("跟随首帧");
    expect(lockSourceLabel("follow_first_last_frame", "Follow first last frame")).toBe("跟随首尾帧");
    expect(lockSourceLabel("custom_lock", "自定义来源")).toBe("自定义来源");
    expect(constraintMessage("duration_2k")).toBe("2K 分辨率下时长仅支持 5、8、10 秒");
    expect(constraintMessage("duration_1080p")).toBe("1080P 分辨率下时长仅支持 6 秒");
    expect(constraintMessage("unknown")).toBe("参数组合不受当前模型支持");
  });
});
