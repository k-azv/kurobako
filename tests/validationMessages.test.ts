import { afterEach, describe, expect, test } from "bun:test";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import {
  renderReferenceAdmissionReason,
  renderValidationIssue,
} from "@/lib/validationMessages";

afterEach(() => {
  resetLocaleForTest();
});

describe("validationMessages bilingual rendering", () => {
  test("renders configuration validation issues from codes and params", () => {
    setLocaleForTest("en");
    expect(renderValidationIssue({ code: "provider_required" })).toBe("No provider selected");
    expect(renderValidationIssue({ code: "provider_unavailable" })).toBe(
      "Previous provider is unavailable; select another model",
    );
    expect(renderValidationIssue({ code: "model_required" })).toBe("No model selected");
    expect(renderValidationIssue({ code: "model_unavailable" })).toBe(
      "Selected model is unavailable for this provider",
    );
    expect(renderValidationIssue({ code: "node_kind_required" })).toBe("Node type is required");
    expect(renderValidationIssue({ code: "node_kind_mismatch" })).toBe(
      "Selected model does not match the node type",
    );
    expect(renderValidationIssue({ code: "input_mode_invalid" })).toBe(
      "Input mode is not supported by the selected model",
    );
    expect(renderValidationIssue({ code: "model_or_mode_unavailable" })).toBe(
      "Select an available provider and model",
    );
    expect(
      renderValidationIssue({
        code: "input_role_invalid",
        params: { slot: "1", role: "last_frame" },
      }),
    ).toBe("Reference 1 cannot be used as Last Frame");
    expect(renderValidationIssue({ code: "input_role_invalid", params: { slot: "2" } })).toBe(
      "Reference 2 role is not supported in this input mode",
    );
    expect(
      renderValidationIssue({
        code: "input_kind_incompatible",
        params: { slot: "1", kind: "audio", role: "first_frame" },
      }),
    ).toBe("Reference 1 (Audio) cannot be used as First Frame");
    expect(
      renderValidationIssue({
        code: "role_max_exceeded",
        params: { role: "first_frame", count: "2", max: "1" },
      }),
    ).toBe("First Frame reference count (2) exceeds limit (1)");
    expect(
      renderValidationIssue({
        code: "role_exclusive",
        params: { roleA: "first_frame", roleB: "last_frame" },
      }),
    ).toBe("First Frame and Last Frame cannot be used together");
    expect(
      renderValidationIssue({
        code: "limit_exceeded",
        params: { kind: "image", count: "2", limit: "1" },
      }),
    ).toBe("Image reference count (2) exceeds limit (1)");
    expect(
      renderValidationIssue({ code: "limit_exceeded", params: { count: "13", limit: "12" } }),
    ).toBe("Media reference count (13) exceeds limit (12)");
    expect(
      renderValidationIssue({
        code: "role_required",
        params: { min: "1", role: "first_frame" },
      }),
    ).toBe("Add at least 1 First Frame reference before submitting");
    expect(renderValidationIssue({ code: "role_required" })).toBe(
      "Add required references before submitting",
    );
    expect(renderValidationIssue({ code: "prompt_required" })).toBe(
      "Enter a prompt or add a text reference before submitting",
    );
    expect(
      renderValidationIssue({
        code: "parameter_value_invalid",
        params: { param: "prompt_optimizer", kind: "toggle" },
      }),
    ).toBe("prompt_optimizer only supports On or Off");
    expect(
      renderValidationIssue({
        code: "parameter_value_invalid",
        params: { param: "duration", kind: "select" },
      }),
    ).toBe("Duration setting is not supported by this model");
    expect(renderValidationIssue({ code: "parameter_unknown" })).toBe(
      "Contains parameters not supported by this model",
    );
    expect(renderValidationIssue({ code: "duration_2k" })).toBe(
      "Duration at 2K is limited to 5, 8, or 10s",
    );
    expect(renderValidationIssue({ code: "video_adaptive_ratio_requires_media" })).toBe(
      "Adaptive aspect ratio requires at least one media reference",
    );
    expect(renderValidationIssue({ code: "music_lyrics_required_for_model" })).toBe(
      "This model requires lyrics from a connected text node; switch models for automatic lyrics",
    );
    expect(renderValidationIssue({ code: "music_instrumental_prompt_missing" })).toBe(
      "Enter an instrumental style prompt",
    );
    expect(renderValidationIssue({ code: "music_prompt_or_lyrics_missing" })).toBe(
      "Enter a music style prompt or provide lyrics from a connected text node",
    );
    expect(renderValidationIssue({ code: "unexpected_code" })).toBe(
      "Current configuration cannot be submitted",
    );

    setLocaleForTest("zh-Hans");
    expect(renderValidationIssue({ code: "provider_required" })).toBe("尚未选择供应商");
    expect(renderValidationIssue({ code: "provider_unavailable" })).toBe(
      "原供应商不可用，请重新选择模型",
    );
    expect(renderValidationIssue({ code: "model_required" })).toBe("尚未选择模型");
    expect(renderValidationIssue({ code: "model_unavailable" })).toBe(
      "所选模型在当前供应商下不可用",
    );
    expect(renderValidationIssue({ code: "node_kind_required" })).toBe("缺少节点类型");
    expect(renderValidationIssue({ code: "node_kind_mismatch" })).toBe("所选模型与节点类型不匹配");
    expect(renderValidationIssue({ code: "input_mode_invalid" })).toBe("所选模型不支持该输入模式");
    expect(renderValidationIssue({ code: "model_or_mode_unavailable" })).toBe(
      "请选择可用的供应商与模型",
    );
    expect(
      renderValidationIssue({
        code: "input_role_invalid",
        params: { slot: "1", role: "last_frame" },
      }),
    ).toBe("参考素材 1 不支持用作尾帧");
    expect(renderValidationIssue({ code: "input_role_invalid", params: { slot: "2" } })).toBe(
      "参考素材 2 的用途不受当前输入模式支持",
    );
    expect(
      renderValidationIssue({
        code: "input_kind_incompatible",
        params: { slot: "1", kind: "audio", role: "first_frame" },
      }),
    ).toBe("参考素材 1（音频）不能用作首帧");
    expect(
      renderValidationIssue({
        code: "role_max_exceeded",
        params: { role: "first_frame", count: "2", max: "1" },
      }),
    ).toBe("首帧参考数量 2 超出上限 1");
    expect(
      renderValidationIssue({
        code: "role_exclusive",
        params: { roleA: "first_frame", roleB: "last_frame" },
      }),
    ).toBe("首帧与尾帧不能同时使用");
    expect(
      renderValidationIssue({
        code: "limit_exceeded",
        params: { kind: "image", count: "2", limit: "1" },
      }),
    ).toBe("图片参考数量 2 超出上限 1");
    expect(
      renderValidationIssue({ code: "limit_exceeded", params: { count: "13", limit: "12" } }),
    ).toBe("参考媒体总数 13 超出上限 12");
    expect(
      renderValidationIssue({
        code: "role_required",
        params: { min: "1", role: "first_frame" },
      }),
    ).toBe("提交前需要至少 1 个首帧参考");
    expect(renderValidationIssue({ code: "role_required" })).toBe("提交前需要补齐必填参考素材");
    expect(renderValidationIssue({ code: "prompt_required" })).toBe(
      "提交前需要填写提示词或提供文本参考",
    );
    expect(
      renderValidationIssue({
        code: "parameter_value_invalid",
        params: { param: "prompt_optimizer", kind: "toggle" },
      }),
    ).toBe("prompt_optimizer只支持开启或关闭");
    expect(
      renderValidationIssue({
        code: "parameter_value_invalid",
        params: { param: "duration", kind: "select" },
      }),
    ).toBe("时长当前设置不受当前模型支持");
    expect(renderValidationIssue({ code: "parameter_unknown" })).toBe("包含当前模型不支持的参数");
    expect(renderValidationIssue({ code: "duration_2k" })).toBe(
      "2K 分辨率下时长仅支持 5、8、10 秒",
    );
    expect(renderValidationIssue({ code: "video_adaptive_ratio_requires_media" })).toBe(
      "自适应宽高比需要至少一个媒体参考素材",
    );
    expect(renderValidationIssue({ code: "music_lyrics_required_for_model" })).toBe(
      "当前模型需通过文本节点连线提供歌词，或切换模型自动生成歌词",
    );
    expect(renderValidationIssue({ code: "music_instrumental_prompt_missing" })).toBe(
      "请填写纯音乐风格提示词",
    );
    expect(renderValidationIssue({ code: "music_prompt_or_lyrics_missing" })).toBe(
      "请填写音乐风格提示词或通过文本节点连线提供歌词",
    );
    expect(renderValidationIssue({ code: "unexpected_code" })).toBe("当前配置无法提交");
  });

  test("renders prompt reference validation and slot diagnostics in en and zh-Hans", () => {
    setLocaleForTest("en");
    expect(
      renderValidationIssue({ code: "prompt_ref_invalid", params: { reason: "missing_slot_id" } }),
    ).toBe("Prompt reference is missing a reference slot; remove and reinsert it");
    expect(renderValidationIssue({ code: "prompt_ref_invalid", params: { reason: "empty" } })).toBe(
      "Referenced content is empty; fill the source or remove this reference",
    );
    expect(
      renderValidationIssue({ code: "prompt_ref_invalid", params: { reason: "missing_slot" } }),
    ).toBe("Referenced input was removed; remove this reference and select again");
    expect(
      renderValidationIssue({ code: "prompt_ref_invalid", params: { reason: "disconnected" } }),
    ).toBe("Referenced input was removed or disconnected; delete or reattach it");
    expect(
      renderValidationIssue({
        code: "prompt_ref_invalid",
        params: { reason: "unavailable_in_mode" },
      }),
    ).toBe("Referenced input is unavailable in this input mode; remove or reselect it");
    expect(renderValidationIssue({ code: "prompt_ref_invalid" })).toBe(
      "Prompt reference is invalid; remove or reselect it",
    );

    setLocaleForTest("zh-Hans");
    expect(
      renderValidationIssue({ code: "prompt_ref_invalid", params: { reason: "missing_slot_id" } }),
    ).toBe("提示词引用缺少参考槽位，请移除后重新插入");
    expect(renderValidationIssue({ code: "prompt_ref_invalid", params: { reason: "empty" } })).toBe(
      "提示词引用的参考内容为空，请补全来源内容或移除该引用",
    );
    expect(
      renderValidationIssue({ code: "prompt_ref_invalid", params: { reason: "missing_slot" } }),
    ).toBe("提示词引用的参考已被移除，请移除该引用后重新选择");
    expect(
      renderValidationIssue({ code: "prompt_ref_invalid", params: { reason: "disconnected" } }),
    ).toBe("该参考已被移除或断开，请删除此引用或重新挂载");
    expect(
      renderValidationIssue({
        code: "prompt_ref_invalid",
        params: { reason: "unavailable_in_mode" },
      }),
    ).toBe("提示词引用的参考在当前输入模式下不可用，请移除或重新选择");
    expect(renderValidationIssue({ code: "prompt_ref_invalid" })).toBe(
      "提示词引用的参考已失效，请移除或重新选择",
    );
  });

  test("renders reference admission reasons in en and zh-Hans", () => {
    setLocaleForTest("en");
    expect(renderReferenceAdmissionReason({ reason_code: "not_loaded" })).toBe(
      "Node configuration is not loaded yet",
    );
    expect(renderReferenceAdmissionReason({ reason_code: "text_not_accepted" })).toBe(
      "This input mode does not accept text references",
    );
    expect(renderReferenceAdmissionReason({ reason_code: "media_not_accepted" })).toBe(
      "This input mode does not accept this media type",
    );
    expect(
      renderReferenceAdmissionReason({
        reason_code: "kind_limit_reached",
        reason_params: { limit: "2", kind: "image" },
      }),
    ).toBe("This input mode supports at most 2 Image references");
    expect(
      renderReferenceAdmissionReason({
        reason_code: "media_limit_reached",
        reason_params: { limit: "12" },
      }),
    ).toBe("This input mode supports at most 12 media references");
    expect(renderReferenceAdmissionReason({ reason_code: "no_available_role" })).toBe(
      "No available reference role",
    );
    expect(renderReferenceAdmissionReason({ reason_code: "quota_full" })).toBe(
      "Reference quota is full for this input mode",
    );
    expect(renderReferenceAdmissionReason({ reason_code: "no_remaining_quota" })).toBe(
      "No remaining reference quota for this input mode",
    );

    setLocaleForTest("zh-Hans");
    expect(renderReferenceAdmissionReason({ reason_code: "not_loaded" })).toBe("节点配置尚未加载");
    expect(renderReferenceAdmissionReason({ reason_code: "text_not_accepted" })).toBe(
      "当前输入模式不接受文本参考",
    );
    expect(renderReferenceAdmissionReason({ reason_code: "media_not_accepted" })).toBe(
      "当前输入模式不接受该媒体类型",
    );
    expect(
      renderReferenceAdmissionReason({
        reason_code: "kind_limit_reached",
        reason_params: { limit: "2", kind: "image" },
      }),
    ).toBe("该输入模式最多支持 2 个图片参考");
    expect(
      renderReferenceAdmissionReason({
        reason_code: "media_limit_reached",
        reason_params: { limit: "12" },
      }),
    ).toBe("该输入模式最多支持 12 个参考媒体");
    expect(renderReferenceAdmissionReason({ reason_code: "no_available_role" })).toBe(
      "没有可用的参考角色",
    );
    expect(renderReferenceAdmissionReason({ reason_code: "quota_full" })).toBe(
      "当前输入模式的参考配额已满",
    );
    expect(renderReferenceAdmissionReason({ reason_code: "no_remaining_quota" })).toBe(
      "当前输入模式暂无可继续添加的参考配额",
    );
  });
});
