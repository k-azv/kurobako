package generation_test

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestMiniMaxCatalogProjection(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service := newTestService(t, nil, t.TempDir())
	provider := mediaProvider(t, service)
	listIDs := func(kind string) ([]string, []generation.ModelCapabilities) {
		t.Helper()
		models, err := service.ListModels(ctx, kind)
		noErr(t, err)
		encoded, err := json.Marshal(models)
		noErr(t, err)
		for _, nullField := range []string{`"limits":null`, `"roles":null`, `"role_rules":null`, `"role_meta":null`, `"parameter_overrides":null`, `"options":null`, `"constraints":null`} {
			if strings.Contains(string(encoded), nullField) {
				t.Fatalf("%s models contain %s: %s", kind, nullField, encoded)
			}
		}
		ids := make([]string, len(models))
		for index, model := range models {
			ids[index] = model.ID
		}
		return ids, models
	}
	videoIDs, videos := listIDs(generation.NodeKindVideo)
	imageIDs, _ := listIDs(generation.NodeKindImage)
	audioIDs, audios := listIDs(generation.NodeKindAudio)
	textIDs, texts := listIDs(generation.NodeKindText)
	if !slices.Equal(videoIDs, []string{"MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-Lite", "MiniMax-H3-Highspeed", "MiniMax-Hailuo-02", "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast"}) ||
		!slices.Equal(imageIDs, []string{"MiniMax-H3-Image", "image-01", "image-01-live"}) ||
		!slices.Equal(audioIDs, []string{"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd", "speech-02-turbo", "speech-02-hd", "music-3.0", "music-2.6", "music-2.5", "music-2.0"}) ||
		!slices.Equal(textIDs, []string{"MiniMax-M3.1-Flash", "MiniMax-M3"}) {
		t.Fatalf("IDs mismatch v=%v i=%v a=%v t=%v", videoIDs, imageIDs, audioIDs, textIDs)
	}
	for _, model := range videos {
		if model.ProviderID != provider.ID || model.ProviderName != provider.Name || model.PresetID != "minimax" ||
			model.NodeKind != generation.NodeKindVideo || model.Protocol != "" {
			t.Fatalf("video model metadata = %#v", model)
		}
	}
	h3 := findModelByName(videos, "MiniMax-H3")
	if h3 == nil || !h3.SupportsCancel || !slices.Equal(modeIDs(*h3), []string{"omni-reference", "first-frame", "first-last-frame", "text-to-video"}) ||
		!slices.Equal(optionValues(*h3, "resolution"), []string{"480P", "768P", "1080P", "2K"}) ||
		!slices.Equal(paramKeys(*h3), []string{"duration", "resolution", "aspect_ratio"}) {
		t.Fatalf("H3 = %#v", h3)
	}
	defaults := generation.DefaultParams(*h3, "omni-reference")
	if defaults["duration"] != "5" || defaults["resolution"] != "768P" || defaults["aspect_ratio"] != "16:9" {
		t.Fatalf("H3 defaults = %v", defaults)
	}
	maxH3 := findModelByName(videos, "MiniMax-H3-Max")
	if maxH3 == nil || !slices.Contains(paramKeys(*maxH3), "prompt_expansion_mode") {
		t.Fatalf("H3-Max = %#v", maxH3)
	}
	hailuo := findModelByName(videos, "MiniMax-Hailuo-02")
	if hailuo == nil || hailuo.SupportsCancel || len(hailuo.Modes) != 3 || len(hailuo.Constraints) < 1 {
		t.Fatalf("Hailuo = %#v", hailuo)
	}
	h3Image := findModelByName(mustModelList(t, service, generation.NodeKindImage), "MiniMax-H3-Image")
	if h3Image == nil || !slices.Contains(paramKeys(*h3Image), "disable_prompt_enhanced") ||
		!slices.Contains(optionValues(*h3Image, "resolution"), "4K") {
		t.Fatalf("H3-image = %#v", h3Image)
	}
	tts := findModelByName(audios, "speech-2.8-turbo")
	if tts == nil || !slices.Equal(modeIDs(*tts), []string{"tts"}) {
		t.Fatalf("tts = %#v", tts)
	}
	voice, ok := findParam(*tts, "voice_id")
	if !ok || voice.Kind != "dynamic_option" || !voice.DynamicOptions || voice.Default != "male-qn-qingse" {
		t.Fatalf("voice param = %#v", voice)
	}
	music := findModelByName(audios, "music-3.0")
	if music == nil || !slices.Contains(paramKeys(*music), "instrumental") {
		t.Fatalf("music = %#v", music)
	}
	for _, model := range texts {
		if model.Protocol != generation.ProtocolOpenAIChat || model.NodeKind != generation.NodeKindText || len(model.Modes) != 1 || model.Modes[0].ID != "script" {
			t.Fatalf("text model = %#v", model)
		}
		if model.SupportsCancel {
			t.Fatalf("text model unexpectedly supports cancel: %#v", model)
		}
	}
}

func TestCatalogResolveValidateAndDisabledFiltering(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service := newTestService(t, nil, t.TempDir())
	media := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "仅启用 H3", PresetID: "minimax", SiteID: "cn", APIKey: "catalog-key",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	if _, err := service.ResolveProviderModel(ctx, media.ID, "image-01", generation.NodeKindImage); !errors.Is(err, generation.ErrModelNotFound) {
		t.Fatalf("disabled model err = %v", err)
	}
	_, err := service.ResolveProviderModel(ctx, media.ID, "MiniMax-H3", generation.NodeKindVideo)
	noErr(t, err)
	if _, err := service.ResolveProviderModel(ctx, media.ID, "MiniMax-H3", generation.NodeKindImage); !errors.Is(err, generation.ErrModelNodeKind) {
		t.Fatalf("kind mismatch err = %v", err)
	}
	if _, err := service.ResolveProviderModel(ctx, "missing", "MiniMax-H3", ""); !errors.Is(err, generation.ErrProviderNotFound) {
		t.Fatalf("missing provider err = %v", err)
	}
	if _, err := service.ResolveProviderModel(ctx, media.ID, "missing", ""); !errors.Is(err, generation.ErrModelNotFound) {
		t.Fatalf("missing model err = %v", err)
	}
	valid, err := service.ValidateConfig(ctx, generation.ValidationRequest{
		ProviderID: media.ID, ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo,
		InputMode: "text-to-video", Prompt: generation.PromptTokensFromText("镜头推进"),
		Params: map[string]string{"duration": "5", "resolution": "768P", "aspect_ratio": "16:9"},
	})
	noErr(t, err)
	if !valid.Valid {
		t.Fatalf("valid request rejected: %#v", valid)
	}
	invalid, err := service.ValidateConfig(ctx, generation.ValidationRequest{
		ProviderID: media.ID, ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo,
		InputMode: "text-to-video", Prompt: generation.PromptTokensFromText("镜头推进"),
		Params: map[string]string{"resolution": "2K", "duration": "15"},
	})
	noErr(t, err)
	if invalid.Valid || !hasIssue(invalid.Errors, generation.ConstraintCodeDuration2K) {
		t.Fatalf("constraint not enforced: %#v", invalid)
	}
	unknownParam, err := service.ValidateConfig(ctx, generation.ValidationRequest{
		ProviderID: media.ID, ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo,
		InputMode: "text-to-video", Prompt: generation.PromptTokensFromText("镜头推进"),
		Params: map[string]string{"legacy": "x"},
	})
	noErr(t, err)
	if unknownParam.Valid || !hasIssue(unknownParam.Errors, "parameter_unknown") {
		t.Fatalf("unknown param accepted: %#v", unknownParam)
	}
	customText := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "自定义文本", BaseURL: "http://127.0.0.1:9", APIKey: "text-key",
		Models: []generation.ProviderModelInput{{
			ModelID: "custom-gpt", NodeKind: generation.NodeKindText,
			Source: generation.ModelSourceManual, Enabled: true, Binding: generation.BindingLLMAnthropicMessages,
		}},
	})
	model, err := service.ResolveProviderModel(ctx, customText.ID, "custom-gpt", generation.NodeKindText)
	noErr(t, err)
	if model.Protocol != generation.ProtocolAnthropicMessages || model.ID != "custom-gpt" {
		t.Fatalf("custom text model = %#v", model)
	}
	noErr(t, service.DeleteProvider(ctx, media.ID))
	if _, err := service.ResolveProviderModel(ctx, media.ID, "MiniMax-H3", generation.NodeKindVideo); !errors.Is(err, generation.ErrProviderNotFound) {
		t.Fatalf("deleted provider err = %v", err)
	}
}

func mustModelList(t *testing.T, service *generation.Service, kind string) []generation.ModelCapabilities {
	t.Helper()
	models, err := service.ListModels(context.Background(), kind)
	noErr(t, err)
	return models
}

func findModelByName(models []generation.ModelCapabilities, id string) *generation.ModelCapabilities {
	for index := range models {
		if models[index].ID == id {
			return &models[index]
		}
	}
	return nil
}

func findParam(model generation.ModelCapabilities, key string) (generation.Parameter, bool) {
	for _, param := range model.Parameters {
		if param.Key == key {
			return param, true
		}
	}
	return generation.Parameter{}, false
}

func optionValues(model generation.ModelCapabilities, key string) []string {
	param, ok := findParam(model, key)
	if !ok {
		return nil
	}
	values := make([]string, 0, len(param.Options))
	for _, option := range param.Options {
		values = append(values, option.Value)
	}
	return values
}

func modeIDs(model generation.ModelCapabilities) []string {
	ids := make([]string, 0, len(model.Modes))
	for _, mode := range model.Modes {
		ids = append(ids, mode.ID)
	}
	return ids
}

func paramKeys(model generation.ModelCapabilities) []string {
	keys := make([]string, 0, len(model.Parameters))
	for _, param := range model.Parameters {
		keys = append(keys, param.Key)
	}
	return keys
}

func hasIssue(issues []generation.ValidationIssue, code string) bool {
	for _, issue := range issues {
		if issue.Code == code {
			return true
		}
	}
	return false
}
