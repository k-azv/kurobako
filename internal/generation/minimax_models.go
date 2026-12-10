package generation

import (
	"fmt"
	"slices"
)

type presetModel struct {
	ID             string
	Kind           string
	SupportsCancel bool
	Modes          []InputMode
	Parameters     []Parameter
	Constraints    []ParameterConstraint
}

// 参数分组用于「更多参数」弹层按用途分节展示，仅对进阶参数声明
const (
	parameterGroupExpression           = "表达与优化"
	parameterGroupGenerateOptimization = "生成优化"
	parameterGroupOutputSpec           = "输出规格"
	parameterGroupGeneration           = "生成参数"
)

const (
	omniReferenceMaxImages     = 9
	omniReferenceMaxVideos     = 3
	omniReferenceMaxAudios     = 3
	omniReferenceMaxTotalMedia = 12
)

var minimaxTextModelIDs = []string{"MiniMax-M3.1-Flash", "MiniMax-M3"}

type miniMaxMediaModelSpec struct {
	ID           string
	Driver       Driver
	CatalogOrder int
	capability   func(string) presetModel
}

// 切片顺序保持既有驱动注册顺序，CatalogOrder 决定能力目录与前端展示顺序
var miniMaxMediaModelSpecs = []miniMaxMediaModelSpec{
	{ID: "image-01", Driver: miniMaxV1ImageDriver{}, CatalogOrder: 9, capability: image01Model},
	{ID: "image-01-live", Driver: miniMaxV1ImageDriver{}, CatalogOrder: 10, capability: image01Model},
	{ID: "MiniMax-H3-Image", Driver: miniMaxH3ImageDriver{}, CatalogOrder: 8, capability: imageH3Model},
	{ID: "speech-2.8-turbo", Driver: miniMaxTTSDriver{}, CatalogOrder: 11, capability: ttsModel},
	{ID: "speech-2.8-hd", Driver: miniMaxTTSDriver{}, CatalogOrder: 12, capability: ttsModel},
	{ID: "speech-2.6-turbo", Driver: miniMaxTTSDriver{}, CatalogOrder: 13, capability: ttsModel},
	{ID: "speech-2.6-hd", Driver: miniMaxTTSDriver{}, CatalogOrder: 14, capability: ttsModel},
	{ID: "speech-02-turbo", Driver: miniMaxTTSDriver{}, CatalogOrder: 15, capability: ttsModel},
	{ID: "speech-02-hd", Driver: miniMaxTTSDriver{}, CatalogOrder: 16, capability: ttsModel},
	{ID: "music-3.0", Driver: miniMaxMusicDriver{}, CatalogOrder: 17, capability: musicModel},
	{ID: "music-2.6", Driver: miniMaxMusicDriver{}, CatalogOrder: 18, capability: musicModel},
	{ID: "music-2.5", Driver: miniMaxMusicDriver{}, CatalogOrder: 19, capability: musicModel},
	{ID: "music-2.0", Driver: miniMaxMusicDriver{}, CatalogOrder: 20, capability: musicModel},
	{ID: "MiniMax-Hailuo-02", Driver: miniMaxV1VideoDriver{}, CatalogOrder: 5, capability: func(id string) presetModel {
		return videoV1Model(id, []string{"512P", "768P", "1080P"}, true)
	}},
	{ID: "MiniMax-Hailuo-2.3", Driver: miniMaxV1VideoDriver{}, CatalogOrder: 6, capability: func(id string) presetModel {
		return videoV1Model(id, []string{"768P", "1080P"}, false)
	}},
	{ID: "MiniMax-Hailuo-2.3-Fast", Driver: miniMaxV1VideoDriver{}, CatalogOrder: 7, capability: func(id string) presetModel {
		return videoV1Model(id, []string{"768P", "1080P"}, false)
	}},
	{ID: "MiniMax-H3", Driver: miniMaxH3VideoDriver{}, CatalogOrder: 1, capability: videoV2Model},
	{ID: "MiniMax-H3-Max", Driver: miniMaxH3VideoDriver{}, CatalogOrder: 2, capability: videoV2Model},
	{ID: "MiniMax-H3-Lite", Driver: miniMaxH3VideoDriver{}, CatalogOrder: 3, capability: videoV2Model},
	{ID: "MiniMax-H3-Highspeed", Driver: miniMaxH3VideoDriver{}, CatalogOrder: 4, capability: videoV2Model},
}

func minimaxPresetModels() []presetModel {
	specs := slices.Clone(miniMaxMediaModelSpecs)
	slices.SortStableFunc(specs, func(left, right miniMaxMediaModelSpec) int {
		return left.CatalogOrder - right.CatalogOrder
	})
	models := make([]presetModel, 0, len(specs)+len(minimaxTextModelIDs))
	for _, spec := range specs {
		models = append(models, spec.capability(spec.ID))
	}
	for _, id := range minimaxTextModelIDs {
		models = append(models, textPresetModel(id))
	}
	return models
}

func MiniMaxMediaModelIDs() []string {
	ids := []string{}
	seen := map[string]struct{}{}
	for _, model := range minimaxPresetModels() {
		if model.Kind == NodeKindText {
			continue
		}
		if _, exists := seen[model.ID]; exists {
			continue
		}
		seen[model.ID] = struct{}{}
		ids = append(ids, model.ID)
	}
	return ids
}

func RegisterMiniMaxMediaDrivers(service *Service) error {
	if service == nil {
		return fmt.Errorf("generation: service is required")
	}
	drivers := miniMaxMediaDriverRegistrations()
	if err := validateMiniMaxMediaDriverRegistrations(drivers); err != nil {
		return err
	}
	for _, entry := range drivers {
		if err := service.RegisterMediaDriver(PresetMiniMax, entry.modelID, entry.driver); err != nil {
			return err
		}
	}
	return nil
}

type mediaDriverRegistration struct {
	modelID string
	driver  Driver
}

func miniMaxMediaDriverRegistrations() []mediaDriverRegistration {
	drivers := make([]mediaDriverRegistration, 0, len(miniMaxMediaModelSpecs))
	for _, spec := range miniMaxMediaModelSpecs {
		drivers = append(drivers, mediaDriverRegistration{modelID: spec.ID, driver: spec.Driver})
	}
	return drivers
}

func validateMiniMaxMediaDriverRegistrations(drivers []mediaDriverRegistration) error {
	want := MiniMaxMediaModelIDs()
	registered := make(map[string]struct{}, len(drivers))
	for _, entry := range drivers {
		if _, exists := registered[entry.modelID]; exists {
			return fmt.Errorf("generation: duplicate MiniMax media driver %q", entry.modelID)
		}
		registered[entry.modelID] = struct{}{}
	}
	wantSet := make(map[string]struct{}, len(want))
	for _, modelID := range want {
		wantSet[modelID] = struct{}{}
	}
	missing := []string{}
	for _, modelID := range want {
		if _, exists := registered[modelID]; !exists {
			missing = append(missing, modelID)
		}
	}
	extra := []string{}
	for _, entry := range drivers {
		if _, exists := wantSet[entry.modelID]; !exists {
			extra = append(extra, entry.modelID)
		}
	}
	if len(drivers) != len(want) || len(missing) != 0 || len(extra) != 0 {
		return fmt.Errorf(
			"generation: MiniMax media driver manifest mismatch: %d drivers for %d preset models (missing=%v extra=%v)",
			len(drivers), len(want), missing, extra,
		)
	}
	return nil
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
			groupedParameter(toggleParameter("prompt_optimizer", "提示词优化", "false", true), parameterGroupGenerateOptimization),
			groupedParameter(toggleParameter("fast_pretreatment", "快速预处理", "false", true), parameterGroupGenerateOptimization),
		},
		Constraints: constraints,
	}
}

func videoV1Model(id string, resolutions []string, firstLastFrame bool) presetModel {
	modes := []InputMode{firstFrameMode()}
	if firstLastFrame {
		modes = append(modes, firstLastFrameMode())
	}
	modes = append(modes, videoTextToVideoMode())
	return presetModel{
		ID:             id,
		Kind:           NodeKindVideo,
		SupportsCancel: false,
		Modes:          modes,
		Parameters: []Parameter{
			selectParameter("duration", "时长", []string{"6", "10"}, "6", false),
			selectParameter("resolution", "分辨率", resolutions, "768P", false),
			groupedParameter(toggleParameter("prompt_optimizer", "提示词优化", "false", true), parameterGroupGenerateOptimization),
			groupedParameter(toggleParameter("fast_pretreatment", "快速预处理", "false", true), parameterGroupGenerateOptimization),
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

func imageH3Model(id string) presetModel {
	return presetModel{
		ID:   id,
		Kind: NodeKindImage,
		Modes: []InputMode{
			inputMode("text-to-image", textRoles(), nil, map[string]int{}, nil),
			inputMode("reference", textImageRoles(), map[string]RoleRule{
				"reference": {Kinds: []string{"text", "image"}, Min: 1},
			}, map[string]int{"image": 16}, nil),
		},
		Parameters: []Parameter{
			aspectRatioParameter("宽高比", []string{"auto", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"}, "16:9"),
			selectParameter("resolution", "分辨率", []string{"1K", "2K", "4K"}, "2K", false),
			groupedParameter(toggleParameter("prompt_optimizer", "提示词优化", "false", true), parameterGroupGenerateOptimization),
			groupedParameter(toggleParameter("aigc_watermark", "AIGC 水印", "false", true), parameterGroupOutputSpec),
		},
	}
}

func image01Model(id string) presetModel {
	return presetModel{
		ID:   id,
		Kind: NodeKindImage,
		Modes: []InputMode{
			inputMode("text-to-image", textRoles(), nil, map[string]int{}, nil),
			inputMode("reference", textImageRoles(), map[string]RoleRule{
				"reference": {Kinds: []string{"text", "image"}, Min: 1},
			}, map[string]int{"image": 1}, nil),
		},
		Parameters: []Parameter{
			aspectRatioParameter("宽高比", []string{"16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "3:2", "2:3"}, "16:9"),
			groupedParameter(toggleParameter("prompt_optimizer", "提示词优化", "false", true), parameterGroupGenerateOptimization),
			groupedParameter(toggleParameter("aigc_watermark", "AIGC 水印", "false", true), parameterGroupOutputSpec),
		},
	}
}

func ttsModel(id string) presetModel {
	return presetModel{
		ID:   id,
		Kind: NodeKindAudio,
		Modes: []InputMode{
			inputMode("tts", textRoles(), nil, map[string]int{}, nil),
		},
		Parameters: []Parameter{
			dynamicParameter("voice_id", "音色", "male-qn-qingse"),
			selectParameter("speed", "语速", []string{"0.5", "0.75", "1", "1.25", "1.5", "2"}, "1", false),
			groupedParameter(selectParameter("emotion", "情感", []string{"auto", "happy", "sad", "angry", "fearful", "disgusted", "surprised", "calm", "fluent", "whisper"}, "auto", true), parameterGroupExpression),
			groupedParameter(selectParameter("format", "格式", []string{"mp3", "wav", "flac"}, "mp3", true), parameterGroupOutputSpec),
			groupedParameter(toggleParameter("english_normalization", "英文规范化", "false", true), parameterGroupExpression),
		},
	}
}

func musicModel(id string) presetModel {
	return presetModel{
		ID:   id,
		Kind: NodeKindAudio,
		Modes: []InputMode{
			inputMode("music", textRoles(), nil, map[string]int{}, nil),
		},
		Parameters: []Parameter{
			toggleParameter("instrumental", "纯音乐", "false", false),
			groupedParameter(selectParameter("format", "格式", []string{"mp3", "wav"}, "mp3", true), parameterGroupOutputSpec),
			groupedParameter(selectParameter("sample_rate", "采样率", []string{"44100", "32000", "24000", "16000"}, "44100", true), parameterGroupOutputSpec),
			groupedParameter(selectParameter("bitrate", "比特率", []string{"256000", "128000", "64000", "32000"}, "256000", true), parameterGroupOutputSpec),
		},
	}
}

func textPresetModel(id string) presetModel {
	return presetModel{
		ID:   id,
		Kind: NodeKindText,
		Modes: []InputMode{
			inputMode("script", textImageRoles(), nil, map[string]int{"image": 5}, nil),
		},
		Parameters: []Parameter{
			groupedParameter(selectParameter("temperature", "温度", []string{"0.3", "0.7", "1.0"}, "0.7", true), parameterGroupGeneration),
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
	omni := inputMode("omni-reference", omniRoles(), map[string]RoleRule{
		"reference": {Kinds: []string{"text", "image", "video", "audio"}, Min: 1},
	}, map[string]int{
		"image": omniReferenceMaxImages,
		"video": omniReferenceMaxVideos,
		"audio": omniReferenceMaxAudios,
	}, nil)
	omni.MaxTotalMedia = omniReferenceMaxTotalMedia
	return []InputMode{
		omni,
		inputMode("first-frame", firstFrameRoles(), map[string]RoleRule{
			"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
		}, map[string]int{"image": 1}, cloneOverrides(aspectOverride)),
		inputMode("first-last-frame", firstLastFrameRoles(), map[string]RoleRule{
			"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
			"last_frame":  {Kinds: []string{"image"}, Min: 1, Max: 1},
		}, map[string]int{"image": 2}, cloneOverrides(aspectOverride)),
		videoTextToVideoMode(),
	}
}

func videoTextToVideoMode() InputMode {
	return inputMode("text-to-video", textRoles(), nil, map[string]int{}, nil)
}

func firstFrameMode() InputMode {
	return inputMode("first-frame", firstFrameRoles(), map[string]RoleRule{
		"first_frame": {Kinds: []string{"image"}, Min: 1, Max: 1},
	}, map[string]int{"image": 1}, nil)
}

func firstLastFrameMode() InputMode {
	return inputMode("first-last-frame", firstLastFrameRoles(), map[string]RoleRule{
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

func roleMetadata(role string) RoleMetadata {
	switch role {
	case "first_frame":
		return RoleMetadata{Label: "首帧", Fixed: true}
	case "last_frame":
		return RoleMetadata{Label: "尾帧", Fixed: true}
	case "reference":
		return RoleMetadata{Label: "参考", Fixed: false}
	default:
		return RoleMetadata{Label: roleLabel(role), Fixed: false}
	}
}

func inputMode(id string, roles map[string][]string, rules map[string]RoleRule, limits map[string]int, overrides map[string]ParameterOverride) InputMode {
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
	roleMeta := make(map[string]RoleMetadata, len(roles))
	for role := range roles {
		roleMeta[role] = roleMetadata(role)
	}
	return InputMode{
		ID:                 id,
		Label:              catalogInputModeLabel(id),
		Roles:              roles,
		RoleRules:          rules,
		RoleMeta:           roleMeta,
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

func selectParameter(key, label string, values []string, defaultValue string, advanced bool) Parameter {
	return Parameter{
		Key:      key,
		Label:    label,
		Kind:     "select",
		Options:  valueOptions(values),
		Default:  defaultValue,
		Advanced: advanced,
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

func toggleParameter(key, label, defaultValue string, advanced bool) Parameter {
	return Parameter{
		Key:      key,
		Label:    label,
		Kind:     "toggle",
		Options:  []ParameterOption{{Value: "true", Label: "开启"}, {Value: "false", Label: "关闭"}},
		Default:  defaultValue,
		Advanced: advanced,
	}
}

func groupedParameter(parameter Parameter, group string) Parameter {
	parameter.Group = group
	return parameter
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
