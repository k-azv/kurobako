package generation

import (
	"context"
	"fmt"
	"slices"
)

type Parameter struct {
	Key     string   `json:"key"`
	Label   string   `json:"label"`
	Values  []string `json:"values"`
	Default string   `json:"default"`
}
type InputMode struct {
	ID     string              `json:"id"`
	Label  string              `json:"label"`
	Roles  map[string][]string `json:"roles"`
	Limits map[string]int      `json:"limits"`
}
type ModelCapabilities struct {
	ID         string      `json:"id"`
	Label      string      `json:"label"`
	NodeKind   string      `json:"node_kind"`
	Modes      []InputMode `json:"modes"`
	Parameters []Parameter `json:"parameters"`
}
type Input struct {
	Kind string `json:"kind"`
	Role string `json:"role"`
}
type Catalog struct{}

func New() *Catalog { return &Catalog{} }
func models() []ModelCapabilities {
	text := InputMode{ID: "text-to-video", Label: "文生视频", Roles: map[string][]string{"reference": {"text"}}, Limits: map[string]int{}}
	first := InputMode{ID: "first-frame", Label: "首帧图生视频", Roles: map[string][]string{"first_frame": {"image"}, "reference": {"text"}}, Limits: map[string]int{"image": 1}}
	last := InputMode{ID: "first-last-frame", Label: "首尾帧图生视频", Roles: map[string][]string{"first_frame": {"image"}, "last_frame": {"image"}, "reference": {"text"}}, Limits: map[string]int{"image": 2}}
	omni := InputMode{ID: "omni-reference", Label: "全能参考", Roles: map[string][]string{"reference": {"text", "image", "video", "audio"}}, Limits: map[string]int{"image": 10, "video": 5, "audio": 5}}
	return []ModelCapabilities{
		{ID: "demo-text", Label: "演示文本配置", NodeKind: "text", Modes: []InputMode{{ID: "script", Label: "剧本生成", Roles: map[string][]string{"reference": {"text", "image"}}, Limits: map[string]int{"image": 5}}}, Parameters: []Parameter{}},
		{ID: "demo-video", Label: "演示视频配置", NodeKind: "video", Modes: []InputMode{text, first, last, omni}, Parameters: []Parameter{{Key: "duration", Label: "时长", Values: []string{"5", "10"}, Default: "5"}, {Key: "aspect_ratio", Label: "宽高比", Values: []string{"16:9", "9:16", "1:1"}, Default: "16:9"}}},
		{ID: "demo-video-text", Label: "演示文生视频配置", NodeKind: "video", Modes: []InputMode{text}, Parameters: []Parameter{{Key: "duration", Label: "时长", Values: []string{"5"}, Default: "5"}}},
		{ID: "demo-audio", Label: "演示语音配置", NodeKind: "audio", Modes: []InputMode{{ID: "tts", Label: "语音合成", Roles: map[string][]string{"reference": {"text"}}, Limits: map[string]int{}}}, Parameters: []Parameter{{Key: "voice", Label: "音色", Values: []string{"neutral", "warm"}, Default: "neutral"}, {Key: "speed", Label: "语速", Values: []string{"0.5", "1", "1.5", "2"}, Default: "1"}}},
		{ID: "demo-image", Label: "演示图片配置", NodeKind: "image", Modes: []InputMode{{ID: "reference", Label: "参考图片", Roles: map[string][]string{"reference": {"text", "image"}}, Limits: map[string]int{"image": 10}}}, Parameters: []Parameter{}},
	}
}
func (*Catalog) ListModels(ctx context.Context, nodeKind string) ([]ModelCapabilities, error) {
	result := []ModelCapabilities{}
	for _, model := range models() {
		if model.NodeKind == nodeKind {
			result = append(result, model)
		}
	}
	return result, ctx.Err()
}
func (*Catalog) GetModelCapabilities(ctx context.Context, modelID string) (ModelCapabilities, error) {
	for _, model := range models() {
		if model.ID == modelID {
			return model, ctx.Err()
		}
	}
	return ModelCapabilities{}, fmt.Errorf("未知模型 %s", modelID)
}
func (catalog *Catalog) CheckCompatibility(ctx context.Context, modelID, modeID string, inputs []Input, params map[string]string) ([]string, error) {
	model, err := catalog.GetModelCapabilities(ctx, modelID)
	if err != nil {
		return nil, err
	}
	warnings := []string{}
	roles := map[string][]string{}
	limits := map[string]int{}
	found := false
	for _, mode := range model.Modes {
		if mode.ID == modeID {
			roles = mode.Roles
			limits = mode.Limits
			found = true
		}
	}
	if !found {
		warnings = append(warnings, "当前模型不支持输入模式 "+modeID)
	}
	compatibleKinds := map[string]struct{}{}
	for _, kinds := range roles {
		for _, kind := range kinds {
			compatibleKinds[kind] = struct{}{}
		}
	}
	counts := map[string]int{}
	for index, input := range inputs {
		if !slices.Contains(roles[input.Role], input.Kind) {
			warnings = append(warnings, fmt.Sprintf("参考素材 %d 的类型 %s 与用途 %s 不兼容", index+1, input.Kind, input.Role))
			continue
		}
		counts[input.Kind]++
	}
	for kind, limit := range limits {
		if _, compatible := compatibleKinds[kind]; !compatible {
			continue
		}
		if counts[kind] > limit {
			warnings = append(warnings, fmt.Sprintf("%s参考数量 %d 超出上限 %d", inputKindLabel(kind), counts[kind], limit))
		}
	}
	for key, value := range params {
		valid := false
		for _, parameter := range model.Parameters {
			if parameter.Key == key && slices.Contains(parameter.Values, value) {
				valid = true
			}
		}
		if !valid {
			warnings = append(warnings, "参数不兼容："+key+"="+value)
		}
	}
	slices.Sort(warnings)
	return warnings, nil
}

func inputKindLabel(kind string) string {
	switch kind {
	case "image":
		return "图片"
	case "video":
		return "视频"
	case "audio":
		return "音频"
	case "text":
		return "文本"
	default:
		return kind
	}
}
