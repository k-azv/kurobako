package minimax

import (
	"slices"

	"github.com/k-azv/kurobako/internal/generation"
)

const (
	namespaceID     = "minimax"
	namespaceName   = "MiniMax"
	presetID        = "minimax"
	protocolVideoV1 = "video-v1"
	protocolVideoV2 = "video-v2"
	protocolImage   = "image"
	protocolImageV1 = "image-v1"
	protocolTTS     = "tts"
	protocolMusic   = "music"

	paramPromptOptimizer       = "prompt_optimizer"
	paramPromptExpansionMode   = "prompt_expansion_mode"
	paramDisablePromptEnhanced = "disable_prompt_enhanced"
	paramEmotion               = "emotion"
	paramEnglishNormalization  = "english_normalization"
	paramInstrumental          = "instrumental"

	groupExpression           = "expression"
	groupGenerateOptimization = "generate_optimization"
	groupOutputSpec           = "output_spec"
)

var minimaxTextModelIDs = []string{"MiniMax-M3.1-Flash", "MiniMax-M3"}

func bilingualLabels(en, zhHans string) map[string]string {
	return map[string]string{
		"en":      en,
		"zh-Hans": zhHans,
	}
}

func labeledOption(value, en, zhHans string) generation.ParamOption {
	return generation.ParamOption{
		Value:         value,
		FallbackLabel: en,
		Labels:        bilingualLabels(en, zhHans),
	}
}

func selectParam(key string, placement generation.ParamPlacement, defaultValue, fallbackLabel, group string, values ...string) generation.ParamSpec {
	options := make([]generation.ParamOption, 0, len(values))
	for _, value := range values {
		options = append(options, generation.ParamOption{Value: value})
	}
	return generation.ParamSpec{
		Key: key, Kind: generation.ParamKindSelect, Placement: placement,
		FallbackLabel: fallbackLabel, Options: options, Default: defaultValue, Group: group,
	}
}

func privateSelectParam(key string, placement generation.ParamPlacement, defaultValue, enLabel, zhLabel, group string, options ...generation.ParamOption) generation.ParamSpec {
	return generation.ParamSpec{
		Key: key, Kind: generation.ParamKindSelect, Placement: placement,
		FallbackLabel: enLabel, Labels: bilingualLabels(enLabel, zhLabel),
		Options: options, Default: defaultValue, Group: group,
	}
}

func toggleParam(key, defaultValue, enLabel, zhLabel, group string) generation.ParamSpec {
	return generation.ParamSpec{
		Key: key, Kind: generation.ParamKindToggle, Placement: generation.ParamPlacementPopover,
		FallbackLabel: enLabel, Labels: bilingualLabels(enLabel, zhLabel),
		Options: []generation.ParamOption{{Value: "true"}, {Value: "false"}},
		Default: defaultValue, Group: group,
	}
}

func optionsFromValues(values ...string) []generation.ParamOption {
	options := make([]generation.ParamOption, 0, len(values))
	for _, value := range values {
		options = append(options, generation.ParamOption{Value: value})
	}
	return options
}

func textRoles() map[string][]string {
	return map[string][]string{"reference": {"text"}}
}

func textImageRoles() map[string][]string {
	return map[string][]string{"reference": {"text", "image"}}
}

func firstFrameRoles() map[string][]string {
	return map[string][]string{"first_frame": {"image"}, "reference": {"text"}}
}

func firstLastFrameRoles() map[string][]string {
	return map[string][]string{"first_frame": {"image"}, "last_frame": {"image"}, "reference": {"text"}}
}

func omniRoles() map[string][]string {
	return map[string][]string{"reference": {"text", "image", "video", "audio"}}
}

func modeSpec(id string, roles map[string][]string, rules map[string]generation.RoleRule, limits map[string]int, overrides map[string]generation.ParamOverride) generation.ModeSpec {
	if rules == nil {
		rules = map[string]generation.RoleRule{}
	}
	if limits == nil {
		limits = map[string]int{}
	}
	if overrides == nil {
		overrides = map[string]generation.ParamOverride{}
	}
	roleMeta := make(map[string]generation.RoleMetadata, len(roles))
	for role := range roles {
		roleMeta[role] = generation.RoleMetadata{Fixed: role == "first_frame" || role == "last_frame"}
	}
	return generation.ModeSpec{
		ID: id, Roles: roles, RoleRules: rules, RoleMeta: roleMeta,
		Limits: limits, ParamOverrides: overrides,
	}
}

func cloneOverrides(overrides map[string]generation.ParamOverride) map[string]generation.ParamOverride {
	if overrides == nil {
		return nil
	}
	cloned := make(map[string]generation.ParamOverride, len(overrides))
	for key, override := range overrides {
		override.Options = slices.Clone(override.Options)
		cloned[key] = override
	}
	return cloned
}

func lockAspectOverride(code, fallbackLabel string) map[string]generation.ParamOverride {
	return map[string]generation.ParamOverride{
		generation.ParamKeyAspectRatio: {
			Locked: true, Default: "adaptive", LockSourceCode: code, LockSourceFallbackLabel: fallbackLabel,
		},
	}
}

func cropAspectOverride(values ...string) map[string]generation.ParamOverride {
	return map[string]generation.ParamOverride{
		generation.ParamKeyAspectRatio: {Options: optionsFromValues(values...)},
	}
}

func h3VideoModes(omniHideAdaptive bool) []generation.ModeSpec {
	nonAdaptive := []string{"16:9", "9:16", "1:1", "4:3", "3:4", "21:9"}
	omniOverrides := map[string]generation.ParamOverride{}
	if omniHideAdaptive {
		omniOverrides = cropAspectOverride(nonAdaptive...)
	}
	omni := modeSpec("omni-reference", omniRoles(), map[string]generation.RoleRule{
		"reference": {Kinds: []string{"text", "image", "video", "audio"}, Min: 1},
	}, map[string]int{"image": 9, "video": 3, "audio": 3}, omniOverrides)
	omni.MaxTotalMedia = 12
	return []generation.ModeSpec{
		omni,
		modeSpec("first-frame", firstFrameRoles(), map[string]generation.RoleRule{
			"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
		}, map[string]int{"image": 1}, lockAspectOverride("follow_first_frame", "Follow first frame")),
		modeSpec("first-last-frame", firstLastFrameRoles(), map[string]generation.RoleRule{
			"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
			"last_frame":  {Kinds: []string{"image"}, Min: 1, Max: 1},
		}, map[string]int{"image": 2}, lockAspectOverride("follow_first_last_frame", "Follow first last frame")),
		modeSpec("text-to-video", textRoles(), nil, nil, cropAspectOverride(nonAdaptive...)),
	}
}

func h3VideoCapabilities(resolutions []string, omniHideAdaptive, includeExpansion bool) generation.Capabilities {
	params := []generation.ParamSpec{
		selectParam(generation.ParamKeyDuration, generation.ParamPlacementPopover, "5", "", "", "5", "8", "10", "15"),
		selectParam(generation.ParamKeyResolution, generation.ParamPlacementPopover, "768P", "", "", resolutions...),
		selectParam(generation.ParamKeyAspectRatio, generation.ParamPlacementPopover, "16:9", "", "", "adaptive", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"),
	}
	if includeExpansion {
		params = append(params, privateSelectParam(
			paramPromptExpansionMode, generation.ParamPlacementPopover, "balanced",
			"Prompt Expansion", "提示词扩写", groupGenerateOptimization,
			labeledOption("disabled", "Disabled", "关闭"),
			labeledOption("balanced", "Balanced", "均衡"),
			labeledOption("quality", "Quality", "高质"),
		))
	}
	constraints := []generation.ParamConstraint{}
	if slices.Contains(resolutions, "2K") {
		constraints = append(constraints, generation.ParamConstraint{
			WhenParam: generation.ParamKeyResolution, WhenValues: []string{"2K"},
			TargetParam: generation.ParamKeyDuration, AllowedValues: []string{"5", "8", "10"},
			Code: "duration_2k", Severity: "error",
		})
	}
	return generation.Capabilities{Modes: h3VideoModes(omniHideAdaptive), Parameters: params, Constraints: constraints}
}

func videoV1Capabilities(resolutions []string, firstLastFrame bool) generation.Capabilities {
	modes := []generation.ModeSpec{
		modeSpec("first-frame", firstFrameRoles(), map[string]generation.RoleRule{
			"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
		}, map[string]int{"image": 1}, nil),
	}
	if firstLastFrame {
		modes = append(modes, modeSpec("first-last-frame", firstLastFrameRoles(), map[string]generation.RoleRule{
			"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
			"last_frame":  {Kinds: []string{"image"}, Min: 1, Max: 1},
		}, map[string]int{"image": 2}, map[string]generation.ParamOverride{
			generation.ParamKeyResolution: {Options: optionsFromValues("768P", "1080P")},
		}))
	}
	modes = append(modes, modeSpec("text-to-video", textRoles(), nil, nil, nil))
	return generation.Capabilities{
		Modes: modes,
		Parameters: []generation.ParamSpec{
			selectParam(generation.ParamKeyDuration, generation.ParamPlacementPopover, "6", "", "", "6", "10"),
			selectParam(generation.ParamKeyResolution, generation.ParamPlacementPopover, "768P", "", "", resolutions...),
			toggleParam(paramPromptOptimizer, "false", "Prompt Optimizer", "提示词优化", groupGenerateOptimization),
		},
		Constraints: []generation.ParamConstraint{{
			WhenParam: generation.ParamKeyResolution, WhenValues: []string{"1080P"},
			TargetParam: generation.ParamKeyDuration, AllowedValues: []string{"6"},
			Code: "duration_1080p", Severity: "error",
		}},
	}
}

func imageH3Capabilities() generation.Capabilities {
	return generation.Capabilities{
		Modes: []generation.ModeSpec{
			modeSpec("text-to-image", textRoles(), nil, nil, nil),
			modeSpec("reference", textImageRoles(), map[string]generation.RoleRule{
				"reference": {Kinds: []string{"text", "image"}, Min: 1},
			}, map[string]int{"image": 16}, map[string]generation.ParamOverride{
				paramDisablePromptEnhanced: {Hidden: true},
			}),
		},
		Parameters: []generation.ParamSpec{
			selectParam(generation.ParamKeyAspectRatio, generation.ParamPlacementPopover, "16:9", "", "", "auto", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"),
			selectParam(generation.ParamKeyResolution, generation.ParamPlacementPopover, "2K", "", "", "1K", "2K", "4K"),
			toggleParam(paramDisablePromptEnhanced, "false", "Disable Prompt Enhancement", "禁用提示词增强", groupGenerateOptimization),
		},
		Constraints: []generation.ParamConstraint{},
	}
}

func imageV1Capabilities() generation.Capabilities {
	return generation.Capabilities{
		Modes: []generation.ModeSpec{
			modeSpec("text-to-image", textRoles(), nil, nil, nil),
			modeSpec("reference", textImageRoles(), map[string]generation.RoleRule{
				"reference": {Kinds: []string{"text", "image"}, Min: 1},
			}, map[string]int{"image": 1}, nil),
		},
		Parameters: []generation.ParamSpec{
			selectParam(generation.ParamKeyAspectRatio, generation.ParamPlacementPopover, "16:9", "", "", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "3:2", "2:3"),
			toggleParam(paramPromptOptimizer, "false", "Prompt Optimizer", "提示词优化", groupGenerateOptimization),
		},
		Constraints: []generation.ParamConstraint{},
	}
}

func ttsVoiceFallbackOptions() []generation.ParamOption {
	return []generation.ParamOption{
		labeledOption("male-qn-qingse", "Youth Male", "青涩青年音色"),
		labeledOption("male-qn-jingying", "Elite Male", "精英青年音色"),
		labeledOption("male-qn-badao", "Bold Male", "霸道青年音色"),
		labeledOption("male-qn-daxuesheng", "College Male", "青年大学生音色"),
		labeledOption("female-shaonv", "Young Female", "少女音色"),
		labeledOption("female-yujie", "Mature Female", "御姐音色"),
		labeledOption("female-chengshu", "Sophisticated Female", "成熟女性音色"),
		labeledOption("female-tianmei", "Sweet Female", "甜美女性音色"),
	}
}

func ttsCapabilities() generation.Capabilities {
	return generation.Capabilities{
		Modes: []generation.ModeSpec{
			modeSpec("tts", textRoles(), nil, nil, nil),
		},
		Parameters: []generation.ParamSpec{
			{
				Key: generation.ParamKeyVoiceID, Kind: generation.ParamKindSearchableSelect,
				Placement: generation.ParamPlacementPrimary, Options: ttsVoiceFallbackOptions(),
				Default: "male-qn-qingse", DynamicOptions: true, AllowCustomValue: true,
			},
			selectParam(generation.ParamKeySpeed, generation.ParamPlacementPopover, "1", "", "", "0.5", "0.75", "1", "1.25", "1.5", "2"),
			selectParam(generation.ParamKeyVolume, generation.ParamPlacementPopover, "1", "", "", "0.5", "1", "1.5", "2"),
			selectParam(generation.ParamKeyPitch, generation.ParamPlacementPopover, "0", "", "", "-6", "-3", "0", "3", "6"),
			privateSelectParam(
				paramEmotion, generation.ParamPlacementPopover, "auto",
				"Emotion", "情绪", groupExpression,
				labeledOption("auto", "Auto", "自动"),
				labeledOption("happy", "Happy", "开心"),
				labeledOption("sad", "Sad", "悲伤"),
				labeledOption("angry", "Angry", "愤怒"),
				labeledOption("fearful", "Fearful", "恐惧"),
				labeledOption("disgusted", "Disgusted", "厌恶"),
				labeledOption("surprised", "Surprised", "惊讶"),
				labeledOption("calm", "Calm", "平静"),
				labeledOption("fluent", "Fluent", "生动"),
				labeledOption("whisper", "Whisper", "低语"),
			),
			selectParam(generation.ParamKeyAudioFormat, generation.ParamPlacementPopover, "mp3", "", groupOutputSpec, "mp3", "wav", "flac"),
			selectParam(generation.ParamKeySampleRate, generation.ParamPlacementPopover, "32000", "", groupOutputSpec, "44100", "32000", "24000", "16000"),
			selectParam(generation.ParamKeyBitrate, generation.ParamPlacementPopover, "128000", "", groupOutputSpec, "256000", "128000", "64000", "32000"),
			toggleParam(paramEnglishNormalization, "false", "English Normalization", "英文文本规整", groupExpression),
		},
		Constraints: []generation.ParamConstraint{},
	}
}

func musicCapabilities(includeInstrumental bool) generation.Capabilities {
	params := make([]generation.ParamSpec, 0, 4)
	if includeInstrumental {
		params = append(params, toggleParam(paramInstrumental, "false", "Instrumental", "纯音乐", ""))
	}
	params = append(params,
		selectParam(generation.ParamKeyAudioFormat, generation.ParamPlacementPopover, "mp3", "", groupOutputSpec, "mp3", "wav"),
		selectParam(generation.ParamKeySampleRate, generation.ParamPlacementPopover, "44100", "", groupOutputSpec, "44100", "32000", "24000", "16000"),
		selectParam(generation.ParamKeyBitrate, generation.ParamPlacementPopover, "256000", "", groupOutputSpec, "256000", "128000", "64000", "32000"),
	)
	var rules map[string]generation.RoleRule
	if !includeInstrumental {
		rules = map[string]generation.RoleRule{
			"reference": {Kinds: []string{"text"}, Min: 1},
		}
	}
	return generation.Capabilities{
		Modes:       []generation.ModeSpec{modeSpec("music", textRoles(), rules, nil, nil)},
		Parameters:  params,
		Constraints: []generation.ParamConstraint{},
	}
}

func builtinMediaModel(modelID, nodeKind, protocolID string, capabilities generation.Capabilities) generation.BuiltinMediaModel {
	return generation.BuiltinMediaModel{
		Namespace: namespaceID, NamespaceName: namespaceName, ModelID: modelID, DisplayName: modelID,
		NodeKind: nodeKind, ProtocolBinding: generation.ProtocolBinding(namespaceID, protocolID).String(),
		Capabilities: capabilities,
	}
}

func builtinMediaModels() []generation.BuiltinMediaModel {
	return []generation.BuiltinMediaModel{
		builtinMediaModel("MiniMax-H3", generation.NodeKindVideo, protocolVideoV2, h3VideoCapabilities([]string{"480P", "768P", "1080P", "2K"}, false, false)),
		builtinMediaModel("MiniMax-H3-Max", generation.NodeKindVideo, protocolVideoV2, h3VideoCapabilities([]string{"480P", "768P", "1080P", "2K"}, false, true)),
		builtinMediaModel("MiniMax-H3-Lite", generation.NodeKindVideo, protocolVideoV2, h3VideoCapabilities([]string{"480P", "768P", "1080P"}, true, false)),
		builtinMediaModel("MiniMax-H3-Highspeed", generation.NodeKindVideo, protocolVideoV2, h3VideoCapabilities([]string{"480P", "768P", "1080P"}, false, false)),
		builtinMediaModel("MiniMax-Hailuo-02", generation.NodeKindVideo, protocolVideoV1, videoV1Capabilities([]string{"512P", "768P", "1080P"}, true)),
		builtinMediaModel("MiniMax-Hailuo-2.3", generation.NodeKindVideo, protocolVideoV1, videoV1Capabilities([]string{"768P", "1080P"}, false)),
		builtinMediaModel("MiniMax-Hailuo-2.3-Fast", generation.NodeKindVideo, protocolVideoV1, videoV1Capabilities([]string{"768P", "1080P"}, false)),
		builtinMediaModel("MiniMax-H3-Image", generation.NodeKindImage, protocolImage, imageH3Capabilities()),
		builtinMediaModel("image-01", generation.NodeKindImage, protocolImageV1, imageV1Capabilities()),
		builtinMediaModel("image-01-live", generation.NodeKindImage, protocolImageV1, imageV1Capabilities()),
		builtinMediaModel("speech-2.8-turbo", generation.NodeKindAudio, protocolTTS, ttsCapabilities()),
		builtinMediaModel("speech-2.8-hd", generation.NodeKindAudio, protocolTTS, ttsCapabilities()),
		builtinMediaModel("speech-2.6-turbo", generation.NodeKindAudio, protocolTTS, ttsCapabilities()),
		builtinMediaModel("speech-2.6-hd", generation.NodeKindAudio, protocolTTS, ttsCapabilities()),
		builtinMediaModel("speech-02-turbo", generation.NodeKindAudio, protocolTTS, ttsCapabilities()),
		builtinMediaModel("speech-02-hd", generation.NodeKindAudio, protocolTTS, ttsCapabilities()),
		builtinMediaModel("music-3.0", generation.NodeKindAudio, protocolMusic, musicCapabilities(true)),
		builtinMediaModel("music-2.6", generation.NodeKindAudio, protocolMusic, musicCapabilities(true)),
		builtinMediaModel("music-2.5", generation.NodeKindAudio, protocolMusic, musicCapabilities(false)),
		builtinMediaModel("music-2.0", generation.NodeKindAudio, protocolMusic, musicCapabilities(false)),
	}
}

func videoV2CommonCapabilities() generation.Capabilities {
	return h3VideoCapabilities([]string{"480P", "768P", "1080P", "2K"}, false, false)
}

func videoV1CommonCapabilities() generation.Capabilities {
	return videoV1Capabilities([]string{"512P", "768P", "1080P"}, true)
}

func imageCommonCapabilities() generation.Capabilities {
	return imageH3Capabilities()
}

func imageV1CommonCapabilities() generation.Capabilities {
	return imageV1Capabilities()
}

func ttsCommonCapabilities() generation.Capabilities {
	return ttsCapabilities()
}

func musicCommonCapabilities() generation.Capabilities {
	return musicCapabilities(true)
}
