package minimax_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
)

func TestRegisterEarlierWithoutLLMProtocolIsRejectedAtFreeze(t *testing.T) {
	t.Parallel()
	reg := generation.NewRegistry()
	if err := minimax.Register(reg, minimax.Options{DataDir: t.TempDir()}); err != nil {
		t.Fatalf("register minimax: %v", err)
	}
	if err := reg.Freeze(); err == nil || !strings.Contains(err.Error(), "llm/openai_chat") {
		t.Fatalf("freeze without llm protocol = %v, want unregistered llm/openai_chat error", err)
	}
	if len(reg.LLMProtocols()) != 0 {
		t.Fatalf("minimax register must not register llm protocols: %v", reg.LLMProtocols())
	}
}

func TestPresetCatalogAndRegistrationEntry(t *testing.T) {
	t.Parallel()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	preset, ok := reg.Preset("minimax")
	if !ok {
		t.Fatal("minimax preset not registered")
	}
	if preset.ID != "minimax" || preset.Name != "MiniMax" || preset.DefaultSiteID != "cn" {
		t.Fatalf("preset identity = %+v", preset)
	}
	if !slices.Equal(preset.SupportedNodeKinds, []string{"video", "image", "audio", "text"}) {
		t.Fatalf("supported node kinds = %v", preset.SupportedNodeKinds)
	}
	if len(preset.Sites) != 2 || preset.Sites[0].ID != "cn" || preset.Sites[0].BaseURL != "https://api.minimaxi.com" ||
		preset.Sites[1].ID != "intl" || preset.Sites[1].BaseURL != "https://api.minimax.io" {
		t.Fatalf("preset sites = %+v", preset.Sites)
	}
	if preset.Prober == nil || preset.Discoverer != nil || preset.FileUploader == nil {
		t.Fatalf("preset optional capabilities prober=%v discoverer=%v uploader=%v", preset.Prober, preset.Discoverer, preset.FileUploader)
	}
	if spec := preset.Prober.ProbeSpec(); spec.ProbeKey != "minimax:account" || spec.Label != "MiniMax" {
		t.Fatalf("probe spec = %+v", spec)
	}

	wantMedia := []string{
		"MiniMax-H3", "MiniMax-H3-Max", "MiniMax-H3-Lite", "MiniMax-H3-Highspeed",
		"MiniMax-Hailuo-02", "MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast",
		"MiniMax-H3-Image", "image-01", "image-01-live",
		"speech-2.8-turbo", "speech-2.8-hd", "speech-2.6-turbo", "speech-2.6-hd", "speech-02-turbo", "speech-02-hd",
		"music-3.0", "music-2.6", "music-2.5", "music-2.0",
	}
	gotMedia := make([]string, 0, len(wantMedia))
	for _, model := range reg.BuiltinMediaModels() {
		gotMedia = append(gotMedia, model.ModelID)
	}
	if !slices.Equal(gotMedia, wantMedia) {
		t.Fatalf("builtin media models = %v, want %v", gotMedia, wantMedia)
	}

	gotPresetMedia := []string{}
	textBindings := map[string]string{}
	for _, builtin := range preset.BuiltinModels {
		if builtin.NodeKind == generation.NodeKindText {
			textBindings[builtin.ModelID] = builtin.Binding
			continue
		}
		gotPresetMedia = append(gotPresetMedia, builtin.ModelID)
	}
	if !slices.Equal(gotPresetMedia, wantMedia) {
		t.Fatalf("preset media catalog = %v", gotPresetMedia)
	}
	if len(preset.BuiltinModels) != 22 || len(textBindings) != 2 ||
		textBindings["MiniMax-M3.1-Flash"] != "llm/openai_chat" || textBindings["MiniMax-M3"] != "llm/openai_chat" {
		t.Fatalf("preset text models = %v (total %d)", textBindings, len(preset.BuiltinModels))
	}

	wantProtocols := []struct{ id, kind, endpoint string }{
		{"video-v1", generation.NodeKindVideo, "/v1/video_generation"},
		{"video-v2", generation.NodeKindVideo, "/v2/video_generation"},
		{"image", generation.NodeKindImage, "/v1/images/generations"},
		{"image-v1", generation.NodeKindImage, "/v1/image_generation"},
		{"tts", generation.NodeKindAudio, "/v1/t2a_v2"},
		{"music", generation.NodeKindAudio, "/v1/music_generation"},
	}
	protocols := reg.MediaProtocols()
	if len(protocols) != len(wantProtocols) {
		t.Fatalf("media protocol count = %d, want %d", len(protocols), len(wantProtocols))
	}
	for index, want := range wantProtocols {
		spec := protocols[index].Spec()
		if spec.Namespace != "minimax" || spec.NamespaceName != "MiniMax" || spec.ProtocolID != want.id ||
			spec.NodeKind != want.kind || spec.EndpointPath != want.endpoint || spec.DisplayName == "" ||
			len(spec.CommonCapabilities.Modes) == 0 {
			t.Fatalf("protocol[%d] spec = %+v", index, spec)
		}
	}
}

func TestAccountProberPingsGetVoiceEndpoint(t *testing.T) {
	t.Parallel()
	var gotPath, gotAuth string
	var gotBody []byte
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		gotPath = request.URL.Path
		gotAuth = request.Header.Get("Authorization")
		gotBody, _ = io.ReadAll(request.Body)
		writer.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(writer, `{"base_resp":{"status_code":0,"status_msg":"success"}}`)
	}))
	t.Cleanup(server.Close)
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	preset, _ := reg.Preset("minimax")
	result := preset.Prober.Ping(context.Background(), testConnection(server.URL, "probe-key"))
	if result.Status != generation.ProbeStatusPassed || result.Error != nil {
		t.Fatalf("probe result = %+v", result)
	}
	if gotPath != "/v1/get_voice" || gotAuth != "Bearer probe-key" || strings.TrimSpace(string(gotBody)) != `{"voice_type":"system"}` {
		t.Fatalf("probe request path=%q auth=%q body=%s", gotPath, gotAuth, gotBody)
	}

	failing := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(writer, `{"base_resp":{"status_code":1004,"status_msg":"invalid key"}}`)
	}))
	t.Cleanup(failing.Close)
	failed := preset.Prober.Ping(context.Background(), testConnection(failing.URL, "probe-key"))
	var taskErr *generation.TaskError
	if failed.Status != generation.ProbeStatusFailed || !errors.As(failed.Error, &taskErr) || taskErr.Code != "auth_failed" {
		t.Fatalf("failed probe = %+v err=%v", failed, failed.Error)
	}

	for _, tc := range []struct {
		name       string
		body       string
		wantStatus generation.ProbeStatus
	}{
		{name: "system_voice_array_only", body: `{"system_voice":[],"voice_cloning":[]}`, wantStatus: generation.ProbeStatusPassed},
		{name: "explicit_success_base_resp_only", body: `{"base_resp":{"status_code":0,"status_msg":"success"}}`, wantStatus: generation.ProbeStatusPassed},
		{name: "empty_2xx", body: ``, wantStatus: generation.ProbeStatusFailed},
		{name: "empty_json_object", body: `{}`, wantStatus: generation.ProbeStatusFailed},
		{name: "unrelated_json_object", body: `{"status":"ok"}`, wantStatus: generation.ProbeStatusFailed},
		{name: "null_system_voice", body: `{"system_voice":null}`, wantStatus: generation.ProbeStatusFailed},
		{name: "object_system_voice", body: `{"system_voice":{}}`, wantStatus: generation.ProbeStatusFailed},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, tc.body)
		}))
		result := preset.Prober.Ping(context.Background(), testConnection(server.URL, "probe-key"))
		server.Close()
		if result.Status != tc.wantStatus {
			t.Fatalf("%s: result = %+v", tc.name, result)
		}
		if tc.wantStatus == generation.ProbeStatusFailed {
			var invalidErr *generation.TaskError
			if !errors.As(result.Error, &invalidErr) || invalidErr.Code != "invalid_response" {
				t.Fatalf("%s: error = %#v", tc.name, result.Error)
			}
		}
	}
}

func TestModelSchemaDeclarationsMatchMiniMaxFacts(t *testing.T) {
	t.Parallel()
	reg := newMiniMaxRegistry(t, t.TempDir(), nil)
	capabilities := func(modelID string) generation.Capabilities {
		t.Helper()
		model, ok := reg.BuiltinMediaModel("model/minimax/" + modelID)
		if !ok {
			t.Fatalf("model %s not registered", modelID)
		}
		return model.Capabilities
	}

	h3Max := capabilities("MiniMax-H3-Max")
	expansion := findParamSpec(t, h3Max, "prompt_expansion_mode")
	if expansion.Kind != generation.ParamKindSelect || expansion.Default != "balanced" ||
		expansion.Labels["en"] != "Prompt Expansion" || expansion.Labels["zh-Hans"] != "提示词扩写" ||
		!slices.Equal(paramOptionValues(expansion.Options), []string{"disabled", "balanced", "quality"}) {
		t.Fatalf("H3-Max prompt_expansion_mode = %+v", expansion)
	}
	for _, option := range expansion.Options {
		if option.Labels["en"] == "" || option.Labels["zh-Hans"] == "" {
			t.Fatalf("H3-Max prompt_expansion_mode option %q missing bilingual labels: %+v", option.Value, option)
		}
	}
	for _, forbidden := range []string{"prompt_optimizer", "fast_pretreatment"} {
		if hasParamSpec(h3Max, forbidden) {
			t.Fatalf("H3-Max must not declare %s", forbidden)
		}
	}
	for _, modelID := range []string{"MiniMax-H3", "MiniMax-H3-Lite", "MiniMax-H3-Highspeed"} {
		caps := capabilities(modelID)
		for _, forbidden := range []string{"prompt_expansion_mode", "prompt_optimizer", "fast_pretreatment"} {
			if hasParamSpec(caps, forbidden) {
				t.Fatalf("%s must not declare %s", modelID, forbidden)
			}
		}
	}
	liteOmni := findModeSpec(t, capabilities("MiniMax-H3-Lite"), "omni-reference")
	if slices.Contains(paramOptionValues(liteOmni.ParamOverrides["aspect_ratio"].Options), "adaptive") {
		t.Fatal("H3-Lite omni-reference must not allow adaptive")
	}
	liteText := findModeSpec(t, capabilities("MiniMax-H3-Lite"), "text-to-video")
	if slices.Contains(paramOptionValues(liteText.ParamOverrides["aspect_ratio"].Options), "adaptive") {
		t.Fatal("H3-Lite text-to-video must not allow adaptive")
	}
	firstFrame := findModeSpec(t, capabilities("MiniMax-H3"), "first-frame")
	if !firstFrame.ParamOverrides["aspect_ratio"].Locked || firstFrame.ParamOverrides["aspect_ratio"].Default != "adaptive" ||
		firstFrame.ParamOverrides["aspect_ratio"].LockSourceCode != "follow_first_frame" {
		t.Fatalf("first-frame aspect override = %+v", firstFrame.ParamOverrides["aspect_ratio"])
	}

	hailuo := capabilities("MiniMax-Hailuo-02")
	if optimizer := findParamSpec(t, hailuo, "prompt_optimizer"); optimizer.Kind != generation.ParamKindToggle || optimizer.Default != "false" {
		t.Fatalf("hailuo prompt_optimizer = %+v", optimizer)
	}
	if hasParamSpec(hailuo, "fast_pretreatment") {
		t.Fatal("hailuo must not declare fast_pretreatment")
	}
	hailuoLast := findModeSpec(t, hailuo, "first-last-frame")
	if !slices.Equal(paramOptionValues(hailuoLast.ParamOverrides["resolution"].Options), []string{"768P", "1080P"}) {
		t.Fatalf("hailuo first-last-frame resolution options = %+v", hailuoLast.ParamOverrides["resolution"].Options)
	}
	for _, modelID := range []string{"MiniMax-Hailuo-2.3", "MiniMax-Hailuo-2.3-Fast"} {
		for _, mode := range capabilities(modelID).Modes {
			if mode.ID == "first-last-frame" {
				t.Fatalf("%s must not declare first-last-frame", modelID)
			}
		}
	}

	h3Image := capabilities("MiniMax-H3-Image")
	enhanced := findParamSpec(t, h3Image, "disable_prompt_enhanced")
	if enhanced.Kind != generation.ParamKindToggle || enhanced.Default != "false" || enhanced.FallbackLabel == "" {
		t.Fatalf("H3-Image disable_prompt_enhanced = %+v", enhanced)
	}
	if hasParamSpec(h3Image, "aigc_watermark") {
		t.Fatal("H3-Image must not declare aigc_watermark")
	}
	if !findModeSpec(t, h3Image, "reference").ParamOverrides["disable_prompt_enhanced"].Hidden {
		t.Fatal("H3-Image reference mode must hide disable_prompt_enhanced")
	}
	for _, modelID := range []string{"image-01", "image-01-live"} {
		caps := capabilities(modelID)
		if hasParamSpec(caps, "aigc_watermark") {
			t.Fatalf("%s must not declare aigc_watermark", modelID)
		}
	}

	tts := capabilities("speech-2.8-turbo")
	voice := findParamSpec(t, tts, "voice_id")
	if voice.Kind != generation.ParamKindSearchableSelect || voice.Placement != generation.ParamPlacementPrimary ||
		!voice.DynamicOptions || !voice.AllowCustomValue || voice.Default != "male-qn-qingse" || len(voice.Options) != 8 {
		t.Fatalf("tts voice_id = %+v", voice)
	}
	for _, option := range voice.Options {
		if option.FallbackLabel == "" {
			t.Fatalf("tts voice option %q missing FallbackLabel", option.Value)
		}
	}
	for _, key := range []string{"speed", "volume", "pitch", "emotion", "audio_format", "sample_rate", "bitrate", "english_normalization"} {
		param := findParamSpec(t, tts, key)
		if param.Placement != generation.ParamPlacementPopover {
			t.Fatalf("tts param %s placement = %s", key, param.Placement)
		}
	}
	if hasParamSpec(tts, "format") {
		t.Fatal("tts must use audio_format instead of format")
	}

	for _, modelID := range []string{"music-3.0", "music-2.6"} {
		if !hasParamSpec(capabilities(modelID), "instrumental") {
			t.Fatalf("%s must declare instrumental", modelID)
		}
	}
	for _, modelID := range []string{"music-2.5", "music-2.0"} {
		if hasParamSpec(capabilities(modelID), "instrumental") {
			t.Fatalf("%s must not declare instrumental", modelID)
		}
	}
}
