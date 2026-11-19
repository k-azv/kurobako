package generation

// Official MiniMax preset. Media generation only supports vendor presets, so
// the model matrix below is the single source of media capabilities.
const presetMiniMax = "minimax"

type presetSite struct {
	ID      string
	Label   string
	BaseURL string
}

var minimaxSites = map[string]presetSite{
	"cn":   {ID: "cn", Label: "中国大陆", BaseURL: "https://api.minimaxi.com"},
	"intl": {ID: "intl", Label: "国际站", BaseURL: "https://api.minimax.io"},
}

var minimaxTextModelIDs = []string{"MiniMax-M3.1-Flash", "MiniMax-M3"}

var textProtocols = []string{
	ProtocolOpenAIChat,
	ProtocolOpenAIResponses,
	ProtocolAnthropicMessages,
	ProtocolGoogleGemini,
}

type presetModel struct {
	ID             string
	Kind           string
	SupportsCancel bool
	Modes          []InputMode
	Parameters     []Parameter
	Constraints    []ParameterConstraint
}

func minimaxSite(siteID string) (presetSite, bool) {
	site, ok := minimaxSites[siteID]
	return site, ok
}

func validTextProtocol(protocol string) bool {
	for _, candidate := range textProtocols {
		if candidate == protocol {
			return true
		}
	}
	return false
}

func minimaxPresetModels() []presetModel {
	models := []presetModel{}
	for _, id := range []string{"MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-Lite", "MiniMax-H3-Highspeed"} {
		models = append(models, videoV2Model(id))
	}
	models = append(models, videoV1Model("MiniMax-Hailuo-02", []string{"512P", "768P", "1080P"}, true))
	models = append(models, videoV1Model("MiniMax-Hailuo-2.3", []string{"768P", "1080P"}, false))
	models = append(models, videoV1Model("MiniMax-Hailuo-2.3-Fast", []string{"768P", "1080P"}, false))
	models = append(models, imageH3Model(), image01Model("image-01"), image01Model("image-01-live"))
	for _, id := range []string{"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd", "speech-02-turbo", "speech-02-hd"} {
		models = append(models, ttsModel(id))
	}
	for _, id := range []string{"music-3.0", "music-2.6", "music-2.5", "music-2.0"} {
		models = append(models, musicModel(id))
	}
	for _, id := range minimaxTextModelIDs {
		models = append(models, textPresetModel(id))
	}
	return models
}

func videoV2Model(id string) presetModel {
	resolutions := []string{"768P", "1080P", "2K"}
	switch id {
	case "MiniMax-H3", "MiniMax-H3-Max":
		resolutions = []string{"480P", "768P", "1080P", "2K"}
	case "MiniMax-H3-Lite", "MiniMax-H3-Highspeed":
		resolutions = []string{"480P", "768P", "1080P"}
	}
	constraints := []ParameterConstraint{}
	if id == "MiniMax-H3" || id == "MiniMax-H3-Max" {
		constraints = append(constraints, ParameterConstraint{
			WhenParam:     "resolution",
			WhenValues:    []string{"2K"},
			TargetParam:   "duration",
			AllowedValues: []string{"5", "8", "10"},
			Message:       "2K 分辨率下时长仅支持 5、8、10 秒",
			Severity:      "error",
		})
	}
	constraints = append(constraints, fastPretreatmentWarning())
	return presetModel{
		ID:             id,
		Kind:           NodeKindVideo,
		SupportsCancel: true,
		Modes:          videoV2Modes(),
		Parameters: []Parameter{
			selectParameter("duration", "时长", []string{"5", "8", "10", "15"}, "5", false),
			selectParameter("resolution", "分辨率", resolutions, "768P", false),
			aspectRatioParameter("宽高比", []string{"adaptive", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"}, "16:9"),
			toggleParameter("prompt_optimizer", "提示词优化", "true", true),
			toggleParameter("fast_pretreatment", "快速预处理", "false", true),
		},
		Constraints: constraints,
	}
}

func videoV1Model(id string, resolutions []string, firstLastFrame bool) presetModel {
	modes := []InputMode{videoTextToVideoMode(), firstFrameMode()}
	if firstLastFrame {
		modes = append(modes, firstLastFrameMode())
	}
	return presetModel{
		ID:             id,
		Kind:           NodeKindVideo,
		SupportsCancel: false,
		Modes:          modes,
		Parameters: []Parameter{
			selectParameter("duration", "时长", []string{"6", "10"}, "6", false),
			selectParameter("resolution", "分辨率", resolutions, "768P", false),
			toggleParameter("prompt_optimizer", "提示词优化", "true", true),
			toggleParameter("fast_pretreatment", "快速预处理", "false", true),
		},
		Constraints: []ParameterConstraint{
			{
				WhenParam:     "resolution",
				WhenValues:    []string{"1080P"},
				TargetParam:   "duration",
				AllowedValues: []string{"6"},
				Message:       "1080P 分辨率下时长仅支持 6 秒",
				Severity:      "error",
			},
			fastPretreatmentWarning(),
		},
	}
}

func imageH3Model() presetModel {
	return presetModel{
		ID:   "MiniMax-H3-Image",
		Kind: NodeKindImage,
		Modes: []InputMode{
			inputMode("text-to-image", "文生图", textRoles(), nil, map[string]int{}, nil),
			inputMode("reference", "参考生图", textImageRoles(), map[string]RoleRule{
				"reference": {Kinds: []string{"text", "image"}, Min: 1},
			}, map[string]int{"image": 16}, nil),
		},
		Parameters: []Parameter{
			aspectRatioParameter("宽高比", []string{"auto", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"}, "16:9"),
			selectParameter("resolution", "分辨率", []string{"1K", "2K", "4K"}, "2K", false),
			toggleParameter("prompt_optimizer", "提示词优化", "false", false),
			toggleParameter("aigc_watermark", "AIGC 水印", "false", true),
		},
	}
}

func image01Model(id string) presetModel {
	return presetModel{
		ID:   id,
		Kind: NodeKindImage,
		Modes: []InputMode{
			inputMode("text-to-image", "文生图", textRoles(), nil, map[string]int{}, nil),
			inputMode("reference", "参考生图", textImageRoles(), map[string]RoleRule{
				"reference": {Kinds: []string{"text", "image"}, Min: 1},
			}, map[string]int{"image": 1}, nil),
		},
		Parameters: []Parameter{
			aspectRatioParameter("宽高比", []string{"16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "3:2", "2:3"}, "16:9"),
			toggleParameter("prompt_optimizer", "提示词优化", "false", false),
			toggleParameter("aigc_watermark", "AIGC 水印", "false", true),
		},
	}
}

func ttsModel(id string) presetModel {
	return presetModel{
		ID:   id,
		Kind: NodeKindAudio,
		Modes: []InputMode{
			inputMode("tts", "语音合成", textRoles(), nil, map[string]int{}, nil),
		},
		Parameters: []Parameter{
			dynamicParameter("voice_id", "音色", "male-qn-qingse"),
			selectParameter("speed", "语速", []string{"0.5", "0.75", "1", "1.25", "1.5", "2"}, "1", false),
			selectParameter("emotion", "情感", []string{"auto", "happy", "sad", "angry", "fearful", "disgusted", "surprised", "calm", "fluent", "whisper"}, "auto", true),
			selectParameter("format", "格式", []string{"mp3", "wav", "flac"}, "mp3", true),
			toggleParameter("english_normalization", "英文规范化", "false", true),
		},
	}
}

func musicModel(id string) presetModel {
	return presetModel{
		ID:   id,
		Kind: NodeKindAudio,
		Modes: []InputMode{
			inputMode("music", "音乐生成", textRoles(), nil, map[string]int{}, nil),
		},
		Parameters: []Parameter{
			toggleParameter("instrumental", "纯音乐", "false", false),
			selectParameter("format", "格式", []string{"mp3", "wav"}, "mp3", true),
			selectParameter("sample_rate", "采样率", []string{"44100", "32000", "24000", "16000"}, "44100", true),
			selectParameter("bitrate", "比特率", []string{"256000", "128000", "64000", "32000"}, "256000", true),
		},
	}
}

func textPresetModel(id string) presetModel {
	return presetModel{
		ID:   id,
		Kind: NodeKindText,
		Modes: []InputMode{
			inputMode("script", "剧本生成", textImageRoles(), nil, map[string]int{"image": 5}, nil),
		},
		Parameters: []Parameter{
			selectParameter("temperature", "温度", []string{"0.3", "0.7", "1.0"}, "0.7", true),
		},
	}
}

func videoV2Modes() []InputMode {
	aspectOverride := map[string]ParameterOverride{
		"aspect_ratio": {
			Disabled: true,
			Options:  []ParameterOption{{Value: "adaptive", Label: "自适应"}},
			Default:  "adaptive",
		},
	}
	return []InputMode{
		videoTextToVideoMode(),
		inputMode("first-frame", "首帧图生视频", firstFrameRoles(), map[string]RoleRule{
			"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
		}, map[string]int{"image": 1}, cloneOverrides(aspectOverride)),
		inputMode("first-last-frame", "首尾帧图生视频", firstLastFrameRoles(), map[string]RoleRule{
			"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
			"last_frame":  {Kinds: []string{"image"}, Min: 1, Max: 1},
		}, map[string]int{"image": 2}, cloneOverrides(aspectOverride)),
		inputMode("omni-reference", "全能参考", omniRoles(), map[string]RoleRule{
			"reference": {Kinds: []string{"text", "image", "video", "audio"}, Min: 1},
		}, map[string]int{"image": 10, "video": 5, "audio": 5}, nil),
	}
}

func videoTextToVideoMode() InputMode {
	return inputMode("text-to-video", "文生视频", textRoles(), nil, map[string]int{}, nil)
}

func firstFrameMode() InputMode {
	return inputMode("first-frame", "首帧图生视频", firstFrameRoles(), map[string]RoleRule{
		"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
	}, map[string]int{"image": 1}, nil)
}

func firstLastFrameMode() InputMode {
	return inputMode("first-last-frame", "首尾帧图生视频", firstLastFrameRoles(), map[string]RoleRule{
		"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
		"last_frame":  {Kinds: []string{"image"}, Min: 1, Max: 1},
	}, map[string]int{"image": 2}, nil)
}

func fastPretreatmentWarning() ParameterConstraint {
	return ParameterConstraint{
		WhenParam:     "fast_pretreatment",
		WhenValues:    []string{"true"},
		TargetParam:   "prompt_optimizer",
		AllowedValues: []string{"true"},
		Message:       "快速预处理仅在提示词优化开启时生效",
		Severity:      "warning",
	}
}

func cloneOverrides(overrides map[string]ParameterOverride) map[string]ParameterOverride {
	if overrides == nil {
		return nil
	}
	clone := make(map[string]ParameterOverride, len(overrides))
	for key, value := range overrides {
		clone[key] = ParameterOverride{
			Disabled: value.Disabled,
			Options:  append([]ParameterOption(nil), value.Options...),
			Default:  value.Default,
		}
	}
	return clone
}

func inputMode(id, label string, roles map[string][]string, rules map[string]RoleRule, limits map[string]int, overrides map[string]ParameterOverride) InputMode {
	if roles == nil {
		roles = map[string][]string{}
	}
	if rules == nil {
		rules = map[string]RoleRule{}
	}
	if limits == nil {
		limits = map[string]int{}
	}
	if overrides == nil {
		overrides = map[string]ParameterOverride{}
	}
	return InputMode{
		ID:                 id,
		Label:              label,
		Roles:              roles,
		RoleRules:          rules,
		Limits:             limits,
		ParameterOverrides: overrides,
	}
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

func selectParameter(key, label string, values []string, defaultValue string, lowFrequency bool) Parameter {
	return Parameter{
		Key:          key,
		Label:        label,
		Kind:         "select",
		Options:      valueOptions(values),
		Default:      defaultValue,
		LowFrequency: lowFrequency,
	}
}

func aspectRatioParameter(label string, values []string, defaultValue string) Parameter {
	return Parameter{
		Key:     "aspect_ratio",
		Label:   label,
		Kind:    "select",
		Options: valueOptions(values),
		Default: defaultValue,
	}
}

func toggleParameter(key, label, defaultValue string, lowFrequency bool) Parameter {
	return Parameter{
		Key:          key,
		Label:        label,
		Kind:         "toggle",
		Options:      []ParameterOption{{Value: "true", Label: "开启"}, {Value: "false", Label: "关闭"}},
		Default:      defaultValue,
		LowFrequency: lowFrequency,
	}
}

func dynamicParameter(key, label, defaultValue string) Parameter {
	return Parameter{
		Key:            key,
		Label:          label,
		Kind:           "dynamic_option",
		Options:        []ParameterOption{},
		Default:        defaultValue,
		DynamicOptions: true,
	}
}

func valueOptions(values []string) []ParameterOption {
	options := make([]ParameterOption, 0, len(values))
	for _, value := range values {
		options = append(options, ParameterOption{Value: value, Label: optionLabel(value)})
	}
	return options
}

func optionLabel(value string) string {
	switch value {
	case "adaptive":
		return "自适应"
	case "auto":
		return "自动"
	default:
		return value
	}
}
