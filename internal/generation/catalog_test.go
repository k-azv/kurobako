package generation_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestMiniMaxCatalogMatrix(test *testing.T) {
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	provider := mediaProvider(test, service)

	video, err := service.ListModels(ctx, generation.NodeKindVideo)
	if err != nil {
		test.Fatal(err)
	}
	videoIDs := []string{}
	for _, model := range video {
		videoIDs = append(videoIDs, model.ID)
	}
	wantVideo := []string{"MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-Lite", "MiniMax-H3-Highspeed", "MiniMax-Hailuo-02", "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast"}
	if !slices.Equal(videoIDs, wantVideo) {
		test.Fatalf("video models = %v", videoIDs)
	}
	for _, model := range video {
		var wantModes []string
		switch model.ID {
		case "MiniMax-Hailuo-02":
			wantModes = []string{"first-frame", "first-last-frame", "text-to-video"}
		case "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast":
			wantModes = []string{"first-frame", "text-to-video"}
		default:
			wantModes = []string{"omni-reference", "first-frame", "first-last-frame", "text-to-video"}
		}
		modeIDs := []string{}
		for _, mode := range model.Modes {
			modeIDs = append(modeIDs, mode.ID)
		}
		if !slices.Equal(modeIDs, wantModes) {
			test.Fatalf("%s modes = %v, want %v", model.ID, modeIDs, wantModes)
		}
	}

	h3 := mustModel(test, service, provider.ID, "MiniMax-H3", generation.NodeKindVideo)
	if !h3.SupportsCancel || h3.ProviderName != provider.Name || h3.Protocol != "" || h3.PresetID != "minimax" {
		test.Fatalf("H3 capabilities = %#v", h3)
	}
	firstFrame, ok := findMode(h3, "first-frame")
	if !ok {
		test.Fatal("H3 missing first-frame")
	}
	if !slices.Equal(firstFrame.Roles["first_frame"], []string{"image"}) {
		test.Fatalf("first-frame roles = %#v", firstFrame.Roles)
	}
	if rule := firstFrame.RoleRules["first_frame"]; rule.Min != 1 || rule.Max != 1 || !slices.Equal(rule.Kinds, []string{"image"}) {
		test.Fatalf("first-frame rule = %#v", rule)
	}
	if firstFrame.Limits["image"] != 1 {
		test.Fatalf("first-frame limits = %#v", firstFrame.Limits)
	}
	override := firstFrame.ParameterOverrides["aspect_ratio"]
	if !override.Disabled || override.Default != "adaptive" || len(override.Options) != 1 || override.Options[0].Value != "adaptive" || override.Options[0].Label != "自适应" {
		test.Fatalf("first-frame aspect override = %#v", override)
	}
	firstLast, ok := findMode(h3, "first-last-frame")
	if !ok || firstLast.Limits["image"] != 2 || firstLast.RoleRules["last_frame"].Min != 1 {
		test.Fatalf("first-last-frame mode = %#v", firstLast)
	}
	omni, ok := findMode(h3, "omni-reference")
	if !ok || !slices.Equal(omni.Roles["reference"], []string{"text", "image", "video", "audio"}) {
		test.Fatalf("omni mode = %#v", omni)
	}
	if omni.Limits["image"] != 10 || omni.Limits["video"] != 5 || omni.Limits["audio"] != 5 {
		test.Fatalf("omni limits = %#v", omni.Limits)
	}
	if rule := omni.RoleRules["reference"]; rule.Min != 1 || !slices.Equal(rule.Kinds, []string{"text", "image", "video", "audio"}) {
		test.Fatalf("omni rule = %#v", rule)
	}
	parameterKeys := []string{}
	for _, parameter := range h3.Parameters {
		parameterKeys = append(parameterKeys, parameter.Key)
	}
	if !slices.Equal(parameterKeys, []string{"duration", "resolution", "aspect_ratio", "prompt_optimizer", "fast_pretreatment"}) {
		test.Fatalf("H3 parameters = %v", parameterKeys)
	}
	if promptOptimizer, ok := parameter(h3, "prompt_optimizer"); !ok || promptOptimizer.Default != "false" || !promptOptimizer.Advanced || promptOptimizer.Group != "生成优化" {
		test.Fatalf("H3 prompt optimizer = %#v", promptOptimizer)
	}
	if fastPretreatment, ok := parameter(h3, "fast_pretreatment"); !ok || fastPretreatment.Default != "false" || !fastPretreatment.Advanced || fastPretreatment.Group != "生成优化" {
		test.Fatalf("H3 fast pretreatment = %#v", fastPretreatment)
	}
	if values := optionValues(h3, "resolution"); !slices.Equal(values, []string{"480P", "768P", "1080P", "2K"}) {
		test.Fatalf("H3 resolutions = %v", values)
	}
	h3Max := mustModel(test, service, provider.ID, "MiniMax-H3-Max", generation.NodeKindVideo)
	if values := optionValues(h3Max, "resolution"); !slices.Equal(values, []string{"480P", "768P", "1080P", "2K"}) {
		test.Fatalf("H3-Max resolutions = %v", values)
	}
	lite := mustModel(test, service, provider.ID, "MiniMax-H3-Lite", generation.NodeKindVideo)
	if values := optionValues(lite, "resolution"); !slices.Equal(values, []string{"480P", "768P", "1080P"}) {
		test.Fatalf("Lite resolutions = %v", values)
	}
	if len(h3.Constraints) != 2 || len(lite.Constraints) != 1 {
		test.Fatalf("constraints = %d/%d", len(h3.Constraints), len(lite.Constraints))
	}
	if constraint := h3.Constraints[0]; constraint.WhenParam != "resolution" || constraint.TargetParam != "duration" ||
		!slices.Equal(constraint.WhenValues, []string{"2K"}) || !slices.Equal(constraint.AllowedValues, []string{"5", "8", "10"}) ||
		constraint.Severity != "error" {
		test.Fatalf("2K constraint = %#v", constraint)
	}
	if constraint := h3.Constraints[1]; constraint.Severity != "warning" || constraint.WhenParam != "fast_pretreatment" {
		test.Fatalf("warning constraint = %#v", constraint)
	}
	defaults := generation.DefaultParams(h3, "first-frame")
	if _, exists := defaults["aspect_ratio"]; exists || defaults["duration"] != "5" ||
		defaults["resolution"] != "768P" || defaults["prompt_optimizer"] != "false" {
		test.Fatalf("first-frame defaults = %#v", defaults)
	}

	hailuo := mustModel(test, service, provider.ID, "MiniMax-Hailuo-02", generation.NodeKindVideo)
	if hailuo.SupportsCancel {
		test.Fatal("V1 Hailuo must not support cancel")
	}
	if values := optionValues(hailuo, "duration"); !slices.Equal(values, []string{"6", "10"}) {
		test.Fatalf("Hailuo durations = %v", values)
	}
	if values := optionValues(hailuo, "resolution"); !slices.Equal(values, []string{"512P", "768P", "1080P"}) {
		test.Fatalf("Hailuo resolutions = %v", values)
	}
	if promptOptimizer, ok := parameter(hailuo, "prompt_optimizer"); !ok || !promptOptimizer.Advanced || promptOptimizer.Group != "生成优化" {
		test.Fatalf("Hailuo prompt optimizer = %#v", promptOptimizer)
	}
	if constraint := hailuo.Constraints[0]; !slices.Equal(constraint.WhenValues, []string{"1080P"}) || !slices.Equal(constraint.AllowedValues, []string{"6"}) {
		test.Fatalf("Hailuo 1080P constraint = %#v", constraint)
	}
	images, err := service.ListModels(ctx, generation.NodeKindImage)
	if err != nil {
		test.Fatal(err)
	}
	imageIDs := []string{}
	for _, model := range images {
		imageIDs = append(imageIDs, model.ID)
	}
	if !slices.Equal(imageIDs, []string{"MiniMax-H3-Image", "image-01", "image-01-live"}) {
		test.Fatalf("image models = %v", imageIDs)
	}
	h3Image := mustModel(test, service, provider.ID, "MiniMax-H3-Image", generation.NodeKindImage)
	if mode, ok := findMode(h3Image, "reference"); !ok || mode.Limits["image"] != 16 || mode.RoleRules["reference"].Min != 1 {
		test.Fatalf("H3 image reference mode = %#v", mode)
	}
	if values := optionValues(h3Image, "aspect_ratio"); !slices.Equal(values, []string{"auto", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"}) {
		test.Fatalf("H3 image aspects = %v", values)
	}
	if promptOptimizer, ok := parameter(h3Image, "prompt_optimizer"); !ok || promptOptimizer.Default != "false" || !promptOptimizer.Advanced || promptOptimizer.Group != "生成优化" {
		test.Fatalf("H3 image prompt optimizer = %#v", promptOptimizer)
	}
	if watermark, ok := parameter(h3Image, "aigc_watermark"); !ok || watermark.Default != "false" || !watermark.Advanced || watermark.Group != "输出规格" {
		test.Fatalf("H3 image watermark = %#v", watermark)
	}
	image01 := mustModel(test, service, provider.ID, "image-01", generation.NodeKindImage)
	if mode, ok := findMode(image01, "reference"); !ok || mode.Limits["image"] != 1 {
		test.Fatalf("image-01 reference mode = %#v", mode)
	}
	if values := optionValues(image01, "aspect_ratio"); !slices.Equal(values, []string{"16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "3:2", "2:3"}) {
		test.Fatalf("image-01 aspects = %v", values)
	}
	if promptOptimizer, ok := parameter(image01, "prompt_optimizer"); !ok || promptOptimizer.Default != "false" || !promptOptimizer.Advanced || promptOptimizer.Group != "生成优化" {
		test.Fatalf("image-01 prompt optimizer = %#v", promptOptimizer)
	}
	if watermark, ok := parameter(image01, "aigc_watermark"); !ok || !watermark.Advanced || watermark.Group != "输出规格" {
		test.Fatalf("image-01 watermark = %#v", watermark)
	}

	audio, err := service.ListModels(ctx, generation.NodeKindAudio)
	if err != nil {
		test.Fatal(err)
	}
	audioIDs := []string{}
	for _, model := range audio {
		audioIDs = append(audioIDs, model.ID)
	}
	wantAudio := []string{"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd", "speech-02-turbo", "speech-02-hd", "music-3.0", "music-2.6", "music-2.5", "music-2.0"}
	if !slices.Equal(audioIDs, wantAudio) {
		test.Fatalf("audio models = %v", audioIDs)
	}
	tts := mustModel(test, service, provider.ID, "speech-2.8-turbo", generation.NodeKindAudio)
	if len(tts.Modes) != 1 || tts.Modes[0].ID != "tts" || tts.Modes[0].Label != "语音合成" {
		test.Fatalf("TTS modes = %#v", tts.Modes)
	}
	voice, ok := parameter(tts, "voice_id")
	if !ok || voice.Kind != "dynamic_option" || !voice.DynamicOptions || voice.Default != "male-qn-qingse" {
		test.Fatalf("voice parameter = %#v", voice)
	}
	if parameter, ok := parameter(tts, "emotion"); !ok || len(parameter.Options) != 10 || !parameter.Advanced || parameter.Group != "表达与优化" {
		test.Fatalf("emotion parameter = %#v", parameter)
	}
	if parameter, ok := parameter(tts, "format"); !ok || !parameter.Advanced || parameter.Group != "输出规格" {
		test.Fatalf("TTS format parameter = %#v", parameter)
	}
	if parameter, ok := parameter(tts, "english_normalization"); !ok || !parameter.Advanced || parameter.Group != "表达与优化" {
		test.Fatalf("TTS english normalization parameter = %#v", parameter)
	}
	music := mustModel(test, service, provider.ID, "music-3.0", generation.NodeKindAudio)
	if len(music.Modes) != 1 || music.Modes[0].ID != "music" || music.Modes[0].Label != "音乐生成" {
		test.Fatalf("music modes = %#v", music.Modes)
	}
	if instrumental, ok := parameter(music, "instrumental"); !ok || instrumental.Label != "纯音乐" || instrumental.Kind != "toggle" {
		test.Fatalf("instrumental parameter = %#v", instrumental)
	}
	if values := optionValues(music, "sample_rate"); !slices.Equal(values, []string{"44100", "32000", "24000", "16000"}) {
		test.Fatalf("music sample rates = %v", values)
	}
	for _, key := range []string{"format", "sample_rate", "bitrate"} {
		if value, ok := parameter(music, key); !ok || value.Group != "输出规格" {
			test.Fatalf("music %s group = %#v", key, value)
		}
	}

	textModels, err := service.ListModels(ctx, generation.NodeKindText)
	if err != nil {
		test.Fatal(err)
	}
	if len(textModels) != 2 || textModels[0].ID != "MiniMax-M3.1-Flash" || textModels[1].ID != "MiniMax-M3" {
		test.Fatalf("text models = %#v", textModels)
	}
	if textModels[0].Protocol != generation.ProtocolOpenAIChat {
		test.Fatalf("minimax text protocol = %q", textModels[0].Protocol)
	}
	script, ok := findMode(textModels[0], "script")
	if !ok || !slices.Equal(script.Roles["reference"], []string{"text", "image"}) || script.Limits["image"] != 5 {
		test.Fatalf("script mode = %#v", script)
	}
	if temperature, ok := parameter(textModels[0], "temperature"); !ok || temperature.Default != "0.7" || !temperature.Advanced || temperature.Group != "生成参数" {
		test.Fatalf("temperature parameter = %#v", temperature)
	}

	for _, kind := range []string{generation.NodeKindText, generation.NodeKindImage, generation.NodeKindVideo, generation.NodeKindAudio} {
		models, err := service.ListModels(ctx, kind)
		if err != nil {
			test.Fatal(err)
		}
		encoded, err := json.Marshal(models)
		if err != nil {
			test.Fatal(err)
		}
		for _, nullField := range []string{`"limits":null`, `"roles":null`, `"role_rules":null`, `"parameter_overrides":null`, `"options":null`, `"constraints":null`} {
			if strings.Contains(string(encoded), nullField) {
				test.Fatalf("%s models marshal %s: %s", kind, nullField, encoded)
			}
		}
	}
}

func TestCatalogTextTrackMergesManualAndDiscoveredModels(test *testing.T) {
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	provider := textProvider(test, service, "MiniMax 文本预设", "minimax", generation.ProtocolOpenAIChat, "")
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, Track: generation.TrackText, PresetID: "minimax", SiteID: "cn",
		Protocol: generation.ProtocolOpenAIChat, ManualModels: []string{"manual-alpha", "MiniMax-M3"},
	}); err != nil {
		test.Fatal(err)
	}
	models, err := service.ListModels(ctx, generation.NodeKindText)
	if err != nil {
		test.Fatal(err)
	}
	ids := []string{}
	for _, model := range models {
		ids = append(ids, model.ID)
	}
	if !slices.Equal(ids, []string{"MiniMax-M3.1-Flash", "MiniMax-M3", "manual-alpha"}) {
		test.Fatalf("minimax text ids = %v", ids)
	}

	custom := textProvider(test, service, "自定义文本", "", generation.ProtocolOpenAIResponses, "http://127.0.0.1:9")
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: custom.ID, Name: custom.Name, Track: generation.TrackText, Protocol: generation.ProtocolOpenAIResponses,
		BaseURL: "http://127.0.0.1:9", ManualModels: []string{"manual-alpha", "manual-beta"},
	}); err != nil {
		test.Fatal(err)
	}
	models, err = service.ListModels(ctx, generation.NodeKindText)
	if err != nil {
		test.Fatal(err)
	}
	customModels := []generation.ModelCapabilities{}
	for _, model := range models {
		if model.ProviderID == custom.ID {
			customModels = append(customModels, model)
		}
	}
	if len(customModels) != 2 || customModels[0].ID != "manual-alpha" || customModels[1].ID != "manual-beta" {
		test.Fatalf("custom text models = %#v", customModels)
	}
	if customModels[0].Protocol != generation.ProtocolOpenAIResponses {
		test.Fatalf("custom protocol = %q", customModels[0].Protocol)
	}
	if _, err := service.ListModels(ctx, generation.NodeKindVideo); err != nil {
		test.Fatal(err)
	}
}

func TestResolveProviderModelErrors(test *testing.T) {
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	provider := mediaProvider(test, service)
	if _, err := service.ResolveProviderModel(ctx, "missing", "MiniMax-H3", generation.NodeKindVideo); !errors.Is(err, generation.ErrProviderNotFound) {
		test.Fatalf("missing provider error = %v", err)
	}
	if _, err := service.ResolveProviderModel(ctx, provider.ID, "unknown", generation.NodeKindVideo); !errors.Is(err, generation.ErrModelNotFound) {
		test.Fatalf("missing model error = %v", err)
	}
	if _, err := service.ResolveProviderModel(ctx, provider.ID, "MiniMax-H3", generation.NodeKindText); !errors.Is(err, generation.ErrModelNodeKind) {
		test.Fatalf("kind mismatch error = %v", err)
	}
	model, err := service.ResolveProviderModel(ctx, provider.ID, "MiniMax-H3", "")
	if err != nil || model.NodeKind != generation.NodeKindVideo {
		test.Fatalf("resolved model = %#v, err = %v", model, err)
	}
}

func TestDiscoverProviderModels(test *testing.T) {
	ctx := context.Background()
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/v1/models" {
			http.NotFound(writer, request)
			return
		}
		if request.Header.Get("Authorization") != "Bearer text-api-key-0123456789" {
			writer.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(writer, `{"data":[{"id":"MiniMax-M3"},{"id":"custom-alpha"},{"id":"custom-beta"},{"id":"custom-alpha"}]}`)
	}))
	defer server.Close()
	dataDir := test.TempDir()
	service := newTestService(test, nil, dataDir)
	provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax 文本", Track: generation.TrackText, PresetID: "minimax", SiteID: "cn",
		Protocol: generation.ProtocolOpenAIChat, BaseURL: server.URL, APIKey: "text-api-key-0123456789",
		ManualModels: []string{"manual-model", "custom-alpha"},
	})
	if err != nil {
		test.Fatal(err)
	}
	result, err := service.DiscoverProviderModels(ctx, provider.ID)
	if err != nil {
		test.Fatal(err)
	}
	if !result.Supported {
		test.Fatalf("discovery not supported: %#v", result)
	}
	if !slices.Equal(result.DiscoveredModels, []string{"MiniMax-M3", "custom-alpha", "custom-beta"}) {
		test.Fatalf("discovered = %v", result.DiscoveredModels)
	}
	wantModels := []string{"MiniMax-M3.1-Flash", "MiniMax-M3", "manual-model", "custom-alpha", "custom-beta"}
	if !slices.Equal(result.Models, wantModels) {
		test.Fatalf("merged models = %v", result.Models)
	}
	summary, err := service.GetProviderSummary(ctx, provider.ID)
	if err != nil {
		test.Fatal(err)
	}
	if !slices.Equal(summary.ManualModels, []string{"manual-model", "custom-alpha"}) || !slices.Equal(summary.Models, wantModels) {
		test.Fatalf("summary after discovery = %#v", summary)
	}
	models, err := service.ListModels(ctx, generation.NodeKindText)
	if err != nil {
		test.Fatal(err)
	}
	found := false
	for _, model := range models {
		if model.ID == "custom-beta" {
			found = true
		}
	}
	if !found {
		test.Fatalf("discovered model missing from catalog: %#v", models)
	}

	reloaded := newTestService(test, nil, dataDir)
	summaries, err := reloaded.ListProviders(ctx)
	if err != nil || len(summaries) != 1 || !slices.Contains(summaries[0].DiscoveredModels, "custom-beta") {
		test.Fatalf("reloaded discovery = %#v, err = %v", summaries, err)
	}
}

func TestDiscoverProviderModelsUnsupportedEndpoints(test *testing.T) {
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	notFound := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusNotFound)
	}))
	defer notFound.Close()
	empty := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(writer, `{"data":[]}`)
	}))
	defer empty.Close()

	textCustom := func(name, baseURL string) generation.ProviderSummary {
		test.Helper()
		provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
			Name: name, Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat,
			BaseURL: baseURL, ManualModels: []string{"manual-only"},
		})
		if err != nil {
			test.Fatal(err)
		}
		return provider
	}
	for _, current := range []struct {
		name     string
		provider generation.ProviderSummary
	}{
		{"not found", textCustom("不支持", notFound.URL)},
		{"empty", textCustom("空列表", empty.URL)},
	} {
		result, err := service.DiscoverProviderModels(ctx, current.provider.ID)
		if err != nil {
			test.Fatalf("%s: %v", current.name, err)
		}
		if result.Supported || result.Notice == "" || !slices.Contains(result.Models, "manual-only") || len(result.DiscoveredModels) != 0 {
			test.Fatalf("%s result = %#v", current.name, result)
		}
	}

	media := mediaProvider(test, service)
	result, err := service.DiscoverProviderModels(ctx, media.ID)
	if err != nil {
		test.Fatal(err)
	}
	if result.Supported || result.Notice == "" || !slices.Contains(result.Models, "MiniMax-H3") {
		test.Fatalf("media discovery = %#v", result)
	}
}

func TestDiscoverProviderModelsRejectsChangedConfiguration(test *testing.T) {
	ctx := context.Background()
	started := make(chan struct{})
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		close(started)
		<-release
		_, _ = io.WriteString(writer, `{"data":[{"id":"custom-alpha"}]}`)
	}))
	defer server.Close()
	service := newTestService(test, nil, test.TempDir())
	provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "竞态", Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: server.URL,
	})
	if err != nil {
		test.Fatal(err)
	}
	type outcome struct {
		result generation.DiscoverModelsResult
		err    error
	}
	done := make(chan outcome, 1)
	go func() {
		result, err := service.DiscoverProviderModels(context.Background(), provider.ID)
		done <- outcome{result: result, err: err}
	}()
	<-started
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, Track: generation.TrackText,
		Protocol: generation.ProtocolOpenAIChat, BaseURL: "http://127.0.0.1:1",
	}); err != nil {
		test.Fatal(err)
	}
	close(release)
	current := <-done
	if !errors.Is(current.err, generation.ErrProviderChanged) {
		test.Fatalf("discovery error = %v", current.err)
	}
	summary, err := service.GetProviderSummary(ctx, provider.ID)
	if err != nil {
		test.Fatal(err)
	}
	if len(summary.DiscoveredModels) != 0 {
		test.Fatalf("stale discovery was written: %#v", summary)
	}
}

func TestDiscoveryBlocksNonLoopback(test *testing.T) {
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "外网", Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat,
		BaseURL: "https://example.com",
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := service.DiscoverProviderModels(ctx, provider.ID); !errors.Is(err, platform.ErrLoopbackOnly) {
		test.Fatalf("discovery error = %v", err)
	}
}

func mustModel(test *testing.T, service *generation.Service, providerID, modelID, nodeKind string) generation.ModelCapabilities {
	test.Helper()
	model, err := service.ResolveProviderModel(context.Background(), providerID, modelID, nodeKind)
	if err != nil {
		test.Fatalf("resolve %s: %v", modelID, err)
	}
	return model
}

func findMode(model generation.ModelCapabilities, modeID string) (generation.InputMode, bool) {
	for _, mode := range model.Modes {
		if mode.ID == modeID {
			return mode, true
		}
	}
	return generation.InputMode{}, false
}

func parameter(model generation.ModelCapabilities, key string) (generation.Parameter, bool) {
	for _, parameter := range model.Parameters {
		if parameter.Key == key {
			return parameter, true
		}
	}
	return generation.Parameter{}, false
}

func optionValues(model generation.ModelCapabilities, key string) []string {
	current, ok := parameter(model, key)
	if !ok {
		return nil
	}
	values := []string{}
	for _, option := range current.Options {
		values = append(values, option.Value)
	}
	return values
}
