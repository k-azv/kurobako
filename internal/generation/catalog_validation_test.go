package generation_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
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
	listIDs := func(kind string) ([]string, []generation.ModelSummary) {
		t.Helper()
		models, err := service.ListModels(ctx, kind)
		noErr(t, err)
		encoded, err := json.Marshal(models)
		noErr(t, err)
		for _, forbidden := range []string{`"modes"`, `"parameters"`, `"constraints"`, `"options"`} {
			if strings.Contains(string(encoded), forbidden) {
				t.Fatalf("%s models leak %s: %s", kind, forbidden, encoded)
			}
		}
		ids := make([]string, len(models))
		for index, model := range models {
			ids[index] = model.ModelID
		}
		return ids, models
	}
	videoIDs, videos := listIDs(generation.NodeKindVideo)
	imageIDs, _ := listIDs(generation.NodeKindImage)
	audioIDs, _ := listIDs(generation.NodeKindAudio)
	textIDs, texts := listIDs(generation.NodeKindText)
	if !slices.Equal(videoIDs, []string{"MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-Lite", "MiniMax-H3-Highspeed", "MiniMax-Hailuo-02", "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast"}) ||
		!slices.Equal(imageIDs, []string{"MiniMax-H3-Image", "image-01", "image-01-live"}) ||
		!slices.Equal(audioIDs, []string{"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd", "speech-02-turbo", "speech-02-hd", "music-3.0", "music-2.6", "music-2.5", "music-2.0"}) ||
		!slices.Equal(textIDs, []string{"MiniMax-M3.1-Flash", "MiniMax-M3"}) {
		t.Fatalf("IDs mismatch v=%v i=%v a=%v t=%v", videoIDs, imageIDs, audioIDs, textIDs)
	}
	for _, model := range videos {
		if model.ProviderID != provider.ID || model.ProviderName != provider.Name ||
			model.NodeKind != generation.NodeKindVideo || model.BindingDisplayName == "" || model.DisplayName == "" {
			t.Fatalf("video summary = %#v", model)
		}
	}
	h3 := service.ResolveModelForNode(ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	if h3.Status != generation.ResolvedModelStatusAvailable || h3.CancelCapability != generation.CancelCapabilityQueuedOnly ||
		!slices.Equal(modeIDs(h3.Capabilities), []string{"omni-reference", "first-frame", "first-last-frame", "text-to-video"}) ||
		!slices.Equal(optionValues(h3.Capabilities, "resolution"), []string{"480P", "768P", "1080P", "2K"}) ||
		!slices.Equal(paramKeys(h3.Capabilities), []string{"duration", "resolution", "aspect_ratio"}) {
		t.Fatalf("H3 = %#v", h3)
	}
	defaults := generation.DefaultParamValues(h3.Capabilities, "omni-reference")
	if defaults["duration"] != "5" || defaults["resolution"] != "768P" || defaults["aspect_ratio"] != "16:9" {
		t.Fatalf("H3 defaults = %v", defaults)
	}
	maxH3 := service.ResolveModelForNode(ctx, provider.ID, "MiniMax-H3-Max", generation.NodeKindVideo)
	if maxH3.Status != generation.ResolvedModelStatusAvailable || !slices.Contains(paramKeys(maxH3.Capabilities), "prompt_expansion_mode") {
		t.Fatalf("H3-Max = %#v", maxH3)
	}
	hailuo := service.ResolveModelForNode(ctx, provider.ID, "MiniMax-Hailuo-02", generation.NodeKindVideo)
	if hailuo.Status != generation.ResolvedModelStatusAvailable || hailuo.CancelCapability != generation.CancelCapabilityNone ||
		len(hailuo.Capabilities.Modes) != 3 || len(hailuo.Capabilities.Constraints) < 1 {
		t.Fatalf("Hailuo = %#v", hailuo)
	}
	h3Image := service.ResolveModelForNode(ctx, provider.ID, "MiniMax-H3-Image", generation.NodeKindImage)
	if h3Image.Status != generation.ResolvedModelStatusAvailable ||
		!slices.Contains(paramKeys(h3Image.Capabilities), "disable_prompt_enhanced") ||
		!slices.Contains(optionValues(h3Image.Capabilities, "resolution"), "4K") {
		t.Fatalf("H3-image = %#v", h3Image)
	}
	tts := service.ResolveModelForNode(ctx, provider.ID, "speech-2.8-turbo", generation.NodeKindAudio)
	if tts.Status != generation.ResolvedModelStatusAvailable ||
		!slices.Equal(modeIDs(tts.Capabilities), []string{"tts"}) {
		t.Fatalf("tts = %#v", tts)
	}
	voice, ok := findParamSpec(tts.Capabilities, "voice_id")
	if !ok || voice.Kind != generation.ParamKindSearchableSelect || !voice.DynamicOptions ||
		!voice.AllowCustomValue || voice.Default != "male-qn-qingse" {
		t.Fatalf("voice param = %#v", voice)
	}
	music := service.ResolveModelForNode(ctx, provider.ID, "music-3.0", generation.NodeKindAudio)
	if music.Status != generation.ResolvedModelStatusAvailable || !slices.Contains(paramKeys(music.Capabilities), "instrumental") {
		t.Fatalf("music = %#v", music)
	}
	for _, summary := range texts {
		resolved := service.ResolveModelForNode(ctx, provider.ID, summary.ModelID, generation.NodeKindText)
		if resolved.Status != generation.ResolvedModelStatusAvailable || resolved.CancelCapability != generation.CancelCapabilityNone ||
			len(resolved.Capabilities.Modes) != 1 || resolved.Capabilities.Modes[0].ID != "script" {
			t.Fatalf("text model %s = %#v", summary.ModelID, resolved)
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
	if models, err := service.ListModels(ctx, generation.NodeKindImage); err != nil || len(models) != 0 {
		t.Fatalf("disabled image models = %#v, %v", models, err)
	}
	disabled := service.ResolveModelForNode(ctx, media.ID, "image-01", generation.NodeKindImage)
	if disabled.Status != generation.ResolvedModelStatusDisabled || !disabled.ProviderExists || disabled.NodeKindMismatch {
		t.Fatalf("disabled resolve = %#v", disabled)
	}
	available := service.ResolveModelForNode(ctx, media.ID, "MiniMax-H3", generation.NodeKindVideo)
	if available.Status != generation.ResolvedModelStatusAvailable || available.NodeKindMismatch {
		t.Fatalf("available resolve = %#v", available)
	}
	mismatch := service.ResolveModelForNode(ctx, media.ID, "MiniMax-H3", generation.NodeKindImage)
	if mismatch.Status != generation.ResolvedModelStatusAvailable || !mismatch.NodeKindMismatch {
		t.Fatalf("kind mismatch resolve = %#v", mismatch)
	}
	missingProvider := service.ResolveModelForNode(ctx, "missing", "MiniMax-H3", generation.NodeKindVideo)
	if missingProvider.Status != generation.ResolvedModelStatusUnavailable || missingProvider.ProviderExists || missingProvider.ProtectedMode {
		t.Fatalf("missing provider resolve = %#v", missingProvider)
	}
	missingModel := service.ResolveModelForNode(ctx, media.ID, "missing", generation.NodeKindVideo)
	if missingModel.Status != generation.ResolvedModelStatusUnavailable || !missingModel.ProviderExists {
		t.Fatalf("missing model resolve = %#v", missingModel)
	}
	h3 := service.ResolveModelForNode(ctx, media.ID, "MiniMax-H3", generation.NodeKindVideo)
	validate := func(params map[string]string) []generation.ValidationIssue {
		return generation.ValidateSchemaInputs(
			h3.Capabilities, "text-to-video", generation.PromptTokensFromText("镜头推进"), nil, params, true,
		)
	}
	if issues := validate(map[string]string{"duration": "5", "resolution": "768P", "aspect_ratio": "16:9"}); len(issues) != 0 {
		t.Fatalf("valid request rejected: %#v", issues)
	}
	if issues := validate(map[string]string{"resolution": "2K", "duration": "15"}); !hasIssue(issues, generation.ConstraintCodeDuration2K) {
		t.Fatalf("constraint not enforced: %#v", issues)
	}
	if issues := validate(map[string]string{"legacy": "x"}); !hasIssue(issues, "parameter_unknown") {
		t.Fatalf("unknown param accepted: %#v", issues)
	}
	customText := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "自定义文本", BaseURL: "http://127.0.0.1:9", APIKey: "text-key",
		Models: []generation.ProviderModelInput{{
			ModelID: "custom-gpt", NodeKind: generation.NodeKindText,
			Source: generation.ModelSourceManual, Enabled: true, Binding: generation.BindingLLMAnthropicMessages,
		}},
	})
	state, err := service.GetProvidersState(ctx)
	noErr(t, err)
	foundText := false
	for _, provider := range state.Providers {
		if provider.ID != customText.ID {
			continue
		}
		for _, model := range provider.Models {
			if model.ModelID == "custom-gpt" && model.Binding == generation.BindingLLMAnthropicMessages &&
				model.BindingStatus == generation.BindingStatusResolved {
				foundText = true
			}
		}
	}
	if !foundText {
		t.Fatalf("custom text provider state = %#v", state)
	}
	noErr(t, service.DeleteProvider(ctx, media.ID))
	models, err := service.ListModels(ctx, generation.NodeKindVideo)
	noErr(t, err)
	if len(models) != 0 {
		t.Fatalf("deleted provider models = %#v", models)
	}
	deleted := service.ResolveModelForNode(ctx, media.ID, "MiniMax-H3", generation.NodeKindVideo)
	if deleted.Status != generation.ResolvedModelStatusUnavailable || deleted.ProviderExists {
		t.Fatalf("deleted provider resolve = %#v", deleted)
	}
}

func TestListModelsLightweightAndProtectedMode(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	service := newTestService(t, nil, dataDir)
	provider := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "保护态账号", PresetID: "minimax", SiteID: "cn", APIKey: "protected-key",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "image-01", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	models, err := service.ListModels(ctx, generation.NodeKindVideo)
	noErr(t, err)
	if len(models) != 1 || models[0].ProviderID != provider.ID || models[0].ModelID != "MiniMax-H3" ||
		models[0].DisplayName == "" || models[0].BindingDisplayName == "" || models[0].NodeKind != generation.NodeKindVideo {
		t.Fatalf("list models = %#v", models)
	}
	raw, err := json.Marshal(models[0])
	noErr(t, err)
	if strings.Contains(string(raw), "parameters") || strings.Contains(string(raw), "modes") || strings.Contains(string(raw), "constraints") {
		t.Fatalf("model summary leaked capability tables: %s", raw)
	}

	corrupt := []byte(`{"schema_version": 1, "providers": [`)
	noErr(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), corrupt, 0o600))
	noErr(t, os.WriteFile(filepath.Join(dataDir, "providers.json.bak"), corrupt, 0o600))
	state, err := service.ReloadProviders(ctx)
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusReadOnlyProtected {
		t.Fatalf("state status = %q", state.Status)
	}
	protectedModels, err := service.ListModels(ctx, generation.NodeKindVideo)
	if err != nil || protectedModels == nil || len(protectedModels) != 0 {
		t.Fatalf("protected list models = %#v, err=%v", protectedModels, err)
	}
	resolved := service.ResolveModelForNode(ctx, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	if !resolved.ProtectedMode || resolved.Status != generation.ResolvedModelStatusUnavailable {
		t.Fatalf("protected resolve = %#v", resolved)
	}
	if _, err := service.ListOptions(ctx, provider.ID, "MiniMax-H3", "voice_id", false); !errors.Is(err, generation.ErrProviderStoreProtected) {
		t.Fatalf("protected list options err = %v", err)
	}
}

func findParamSpec(caps generation.Capabilities, key string) (generation.ParamSpec, bool) {
	for _, param := range caps.Parameters {
		if param.Key == key {
			return param, true
		}
	}
	return generation.ParamSpec{}, false
}

func optionValues(caps generation.Capabilities, key string) []string {
	param, ok := findParamSpec(caps, key)
	if !ok {
		return nil
	}
	values := make([]string, 0, len(param.Options))
	for _, option := range param.Options {
		values = append(values, option.Value)
	}
	return values
}

func modeIDs(caps generation.Capabilities) []string {
	ids := make([]string, 0, len(caps.Modes))
	for _, mode := range caps.Modes {
		ids = append(ids, mode.ID)
	}
	return ids
}

func paramKeys(caps generation.Capabilities) []string {
	keys := make([]string, 0, len(caps.Parameters))
	for _, param := range caps.Parameters {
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
